import { test } from "node:test";
import assert from "node:assert/strict";
import { RTCPeerConnection, RTCRtpCodecParameters, RTCSessionDescription, RTCIceCandidate } from "werift";
import { doorbellRtcOffer, doorbellRtcAnswer } from "../src/stream/doorbell-rtc-offer.ts";

const h264 = (pt = 96) => new RTCRtpCodecParameters({ mimeType: "video/H264", clockRate: 90000, payloadType: pt,
  parameters: "packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1" });
const gathered = (pc: RTCPeerConnection) => new Promise<void>(r => { if (pc.iceGatheringState === "complete") r(); else pc.iceGatheringStateChange.subscribe(s => { if (s === "complete") r(); }); });

/** Camera-like offer: audio + video + application, transport attributes on the video section only, candidates trickled. */
async function run(stripApp: boolean) {
  const camera = new RTCPeerConnection({ codecs: { audio: [new RTCRtpCodecParameters({ mimeType: "audio/PCMU", clockRate: 8000, channels: 1, payloadType: 0 })], video: [h264()] } });

  camera.addTransceiver("video", { direction: "sendonly" });
  const channel = camera.createDataChannel("WebrtcDataChannel");
  await camera.setLocalDescription(await camera.createOffer());
  await gathered(camera);
  const full = camera.localDescription!.sdp;
  const candidates = full.split("\r\n").filter(l => l.startsWith("a=candidate:"));
  // Rebuild: drop candidates (trickle later); on non-video sections drop transport attributes when asked.
  const out: string[] = []; let kind = "";
  for (const line of full.split("\r\n")) {
    if (line.startsWith("m=")) kind = line.split(" ")[0]!;
    if (line.startsWith("a=candidate:") || line === "a=end-of-candidates") continue;
    if (stripApp && kind !== "m=video" && /^a=(ice-ufrag|ice-pwd|fingerprint|setup|ice-options):/.test(line)) continue;
    out.push(line);
  }
  const offer = doorbellRtcOffer(out.join("\r\n"), true);
  const gateway = new RTCPeerConnection({ codecs: { audio: [], video: [h264(offer.payloadType)] } });
  let opened = false;
  gateway.onDataChannel.subscribe(c => { c.onopen = () => { opened = true; }; if (c.readyState === "open") opened = true; });
  try {
    await gateway.setRemoteDescription(new RTCSessionDescription(offer.sdp, "offer"));
    for (const c of candidates) await gateway.addIceCandidate(new RTCIceCandidate({ candidate: c.slice(2), sdpMid: offer.mid, sdpMLineIndex: 0 }));
    await gateway.setLocalDescription(await gateway.createAnswer());
    await gathered(gateway);
    const wire = doorbellRtcAnswer(offer, gateway.localDescription!.sdp);
    if (process.env.E10_DUMP) console.log(wire.split("\r\n").filter(l => /^(m=|a=(mid|setup|group|sctp|max-message|inactive|sendonly|recvonly|rtpmap))/.test(l)).join("\n"));
    await camera.setRemoteDescription(new RTCSessionDescription(wire, "answer"));
    const ok = await new Promise<boolean>(r => { const t = setTimeout(() => r(false), 10000); const i = setInterval(() => { if (channel.readyState === "open" && gateway.connectionState === "connected") { clearInterval(i); clearTimeout(t); r(true); } }, 50); });
    return { ok, state: gateway.connectionState, opened };
  } finally { await gateway.close(); await camera.close(); }
}

test("camera-like offer with transport attributes on every section connects", { timeout: 30000 }, async () => {
  const r = await run(false); assert.equal(r.ok, true, JSON.stringify(r));
});

test("camera-like offer with transport attributes only on video connects", { timeout: 30000 }, async () => {
  const r = await run(true); assert.equal(r.ok, true, JSON.stringify(r));
});
