import { test } from "node:test";
import assert from "node:assert/strict";
import { RTCPeerConnection, RTCRtpCodecParameters, RTCSessionDescription, type RTCDataChannel } from "werift";
import { doorbellRtcOffer, doorbellRtcAnswer } from "../src/stream/doorbell-rtc-offer.ts";
import { E10DataProbe, e10DataShape } from "../src/stream/e10-data-channel.ts";
import { nvrHeartbeat, nvrPackets } from "../src/stream/nvr-protocol.ts";

const h264 = (payloadType = 96) => new RTCRtpCodecParameters({ mimeType: "video/H264", clockRate: 90000, payloadType,
  parameters: "packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1" });

/** A local werift peer standing in for the camera: sendonly H.264 video plus a bundled data channel. */
async function cameraOffer(withChannel: boolean) {
  const camera = new RTCPeerConnection({ codecs: { audio: [], video: [h264()] } });
  camera.addTransceiver("video", { direction: "sendonly" });
  const channel = withChannel ? camera.createDataChannel("WebrtcDataChannel") : null;
  await camera.setLocalDescription(await camera.createOffer());
  await new Promise<void>(resolve => { if (camera.iceGatheringState === "complete") resolve(); else camera.iceGatheringStateChange.subscribe(s => { if (s === "complete") resolve(); }); });
  return { camera, channel, sdp: camera.localDescription!.sdp };
}

test("default parse still rejects SCTP and answers video only (unchanged behaviour)", async () => {
  const { camera, sdp } = await cameraOffer(true);
  try {
    const offer = doorbellRtcOffer(sdp);
    assert.equal(offer.applicationMid, undefined);
    assert.equal(offer.sdp.split("\r\n").filter(l => l.startsWith("m=")).length, 1);
    assert.ok(offer.media.some(m => m.line.startsWith("m=application ")));
  } finally { await camera.close(); }
});

test("opt-in parse keeps a bundled SCTP section; offer without SCTP is unchanged", async () => {
  const a = await cameraOffer(true), b = await cameraOffer(false);
  try {
    const kept = doorbellRtcOffer(a.sdp, true);
    assert.ok(kept.applicationMid);
    assert.equal(kept.sdp.split("\r\n").filter(l => l.startsWith("m=")).length, 2);
    assert.match(kept.sdp, new RegExp(`a=group:BUNDLE .*${kept.applicationMid}`));
    const none = doorbellRtcOffer(b.sdp, true);
    assert.equal(none.applicationMid, undefined);
    assert.equal(none.sdp, doorbellRtcOffer(b.sdp).sdp);
  } finally { await a.camera.close(); await b.camera.close(); }
});

test("loopback: gateway answers video + data, channel opens, probe sends one quality request", { timeout: 20000 }, async () => {
  const { camera, channel, sdp } = await cameraOffer(true);
  const offer = doorbellRtcOffer(sdp, true);
  const gateway = new RTCPeerConnection({ codecs: { audio: [], video: [h264(offer.payloadType)] } });
  const lines: string[] = [];
  const probe = new E10DataProbe({ administrator: "admin_1", quality: 3, log: line => lines.push(line) });
  const received: Buffer[] = [];
  channel!.onmessage = event => { if (Buffer.isBuffer(event.data)) received.push(event.data); };
  gateway.onDataChannel.subscribe(c => probe.attach(c, "remote"));
  try {
    await gateway.setRemoteDescription(new RTCSessionDescription(offer.sdp, "offer"));
    await gateway.setLocalDescription(await gateway.createAnswer());
    await new Promise<void>(resolve => { if (gateway.iceGatheringState === "complete") resolve(); else gateway.iceGatheringStateChange.subscribe(s => { if (s === "complete") resolve(); }); });
    const wire = doorbellRtcAnswer(offer, gateway.localDescription!.sdp);
    assert.equal(wire.split("\r\n").filter(l => l.startsWith("m=")).length, offer.media.length);
    await camera.setRemoteDescription(new RTCSessionDescription(wire, "answer"));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("channel did not open")), 15000);
      const check = setInterval(() => { if (channel!.readyState === "open") { clearInterval(check); clearTimeout(t); resolve(); } }, 50);
    });
    probe.firstVideo(() => null);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no quality request; log: ${lines.join(" | ")}`)), 8000);
      const check = setInterval(() => { if (received.length >= 2) { clearInterval(check); clearTimeout(t); resolve(); } }, 50);
    });
    assert.ok(probe.sent);
    assert.deepEqual(received[0], nvrHeartbeat());
    const ptcs = received[1]!;
    assert.equal(ptcs.toString("latin1", 0, 4), "PTCS");
    const body = ptcs.subarray(28, 28 + ptcs.readUInt32LE(12));
    assert.equal(body.toString("latin1", 0, 4), "XZYH");
    assert.equal(body.readUInt16LE(4), 1350);
    const json = JSON.parse(body.subarray(16).toString("utf8"));
    assert.equal(json.cmd, 2730); assert.equal(json.payload.quality, 3); assert.equal(json.payload.sensor, 0);
    assert.ok(lines.some(l => l.startsWith("event=quality_sent value=3")));
    assert.ok(lines.every(l => !l.includes("admin_1")), "account id must not be logged");
    // Reply shapes are logged value-free.
    channel!.send(nvrPackets(Buffer.concat([Buffer.from("XZYH"), Buffer.alloc(12), Buffer.from(JSON.stringify({ cmd: 2730, mIntRet: 0, payload: { quality: 3 } }))]), 0, 1)[0]!);
    await new Promise(r => setTimeout(r, 300));
    const reply = lines.find(l => l.includes("json_cmd=2730"));
    assert.ok(reply, lines.join(" | "));
    assert.ok(reply!.includes("payload_keys=quality") && !reply!.includes("quality\":3"));
  } finally { probe.stop(); await gateway.close(); await camera.close(); }
});

test("probe without a remote channel opens one local fallback only when a quality is set", async () => {
  const timers: (() => void)[] = [];
  const setTimer = (cb: () => void) => { timers.push(cb); return {}; };
  let created = 0;
  const observe = new E10DataProbe({ administrator: "a", quality: null, log: () => {}, setTimer });
  observe.firstVideo(() => { created++; return null; });
  assert.equal(timers.length, 0);
  const lines: string[] = [];
  const ask = new E10DataProbe({ administrator: "a", quality: 2, log: l => lines.push(l), setTimer });
  ask.firstVideo(() => { created++; return null; });
  timers.forEach(t => t());
  assert.equal(created, 1);
  assert.ok(lines.includes("event=local_channel_unavailable"));
});

test("invalid quality values are ignored and logging failures never throw", () => {
  const p = new E10DataProbe({ administrator: "a", quality: 9, log: () => { throw new Error("x"); } });
  const fake = { label: "WebrtcDataChannel", ordered: true, readyState: "open", send: () => { throw new Error("must not send"); } } as unknown as RTCDataChannel;
  p.attach(fake, "remote"); p.firstVideo(() => null);
  assert.equal(p.sent, false);
  p.stop();
});

test("shape lines carry no values", () => {
  assert.equal(e10DataShape("{\"cmd\":1,\"secret\":\"abc\"}"), "kind=text bytes=24 json_keys=cmd,secret json_cmd=1");
  assert.match(e10DataShape(nvrHeartbeat()), /xzyh_at=20 xzyh_cmd=1139/);
  assert.equal(e10DataShape(Buffer.from([1, 2, 3])), "kind=binary bytes=3 head=...");
});

import { e10SdpShape, e10DataCircuit } from "../src/stream/e10-data-channel.ts";

test("SDP shape carries names, roles and counts only", () => {
  const sdp = ["v=0", "o=- 1 2 IN IP4 10.1.2.3", "a=group:BUNDLE 0 1", "a=ice-ufrag:SECRETUFRAG", "m=video 40000 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 192.168.1.186",
    "a=mid:0", "a=setup:actpass", "a=ice-pwd:SECRETPASSWORDSECRETPASSWORD", "a=fingerprint:sha-256 AA:BB", "a=candidate:1 1 udp 1 192.168.1.186 40000 typ host",
    "m=application 0 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:1", "a=sctp-port:5000"].join("\r\n");
  const shape = e10SdpShape(sdp);
  for (const secret of ["SECRET", "192.168", "10.1.2.3", "AA:BB", "40000"]) assert.ok(!shape.includes(secret), `${secret} leaked: ${shape}`);
  assert.match(shape, /session_attrs=group,ice-ufrag bundle=0\+1/);
  assert.match(shape, /\[video port0=false proto=UDP\/TLS\/RTP\/SAVPF mid=0 setup=actpass candidates=1 attrs=candidate,fingerprint,ice-pwd,mid,setup\]/);
  assert.match(shape, /\[application port0=true proto=UDP\/DTLS\/SCTP mid=1 setup=none candidates=0 attrs=mid,sctp-port\]/);
});

test("fallback trips once and stays tripped", () => {
  assert.equal(e10DataCircuit.tripped, false);
  assert.equal(e10DataCircuit.trip(), true);
  assert.equal(e10DataCircuit.trip(), false);
  assert.equal(e10DataCircuit.tripped, true);
  e10DataCircuit.tripped = false;
});
