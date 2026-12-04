import { test } from "node:test";
import assert from "node:assert/strict";
import { RTCPeerConnection, RTCRtpCodecParameters, RTCSessionDescription } from "werift";
import { doorbellRtcOffer, doorbellRtcAnswer } from "../src/stream/doorbell-rtc-offer.ts";
import { e10SdpShape } from "../src/stream/e10-data-channel.ts";

const h264 = (pt = 96, parameters = "packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1") =>
  new RTCRtpCodecParameters({ mimeType: "video/H264", clockRate: 90000, payloadType: pt, parameters });
const gathered = (pc: RTCPeerConnection) => new Promise<void>(r => { if (pc.iceGatheringState === "complete") r(); else pc.iceGatheringStateChange.subscribe(s => { if (s === "complete") r(); }); });

test("E10-shaped offer (audio first with all candidates, video, data): audio+video+data accepted, channel opens, video flows", { timeout: 30000 }, async () => {
  const camera = new RTCPeerConnection({ codecs: { audio: [new RTCRtpCodecParameters({ mimeType: "audio/PCMU", clockRate: 8000, channels: 1, payloadType: 0 })], video: [h264()] } });
  camera.addTransceiver("audio", { direction: "sendrecv" });
  const videoTx = camera.addTransceiver("video", { direction: "sendonly" });
  const channel = camera.createDataChannel("WebrtcDataChannel");
  await camera.setLocalDescription(await camera.createOffer());
  await gathered(camera);
  // Move every candidate to the first (audio) section, as the E10 does.
  let index = -1; const candidates: string[] = []; const rest: string[][] = [[]];
  for (const line of camera.localDescription!.sdp.split("\r\n")) {
    if (line.startsWith("m=")) { index++; rest.push([line]); continue; }
    if (line.startsWith("a=candidate:")) { candidates.push(line); continue; }
    if (line === "a=end-of-candidates") continue;
    rest.at(-1)!.push(line);
  }
  rest[1]!.push(...candidates);
  const offerSdp = rest.flat().filter(Boolean).join("\r\n") + "\r\n";
  assert.match(e10SdpShape(offerSdp), /\[audio .*candidates=[1-9].*\] \[video .*candidates=0.*\] \[application .*candidates=0/);

  const offer = doorbellRtcOffer(offerSdp, true);
  assert.ok(offer.applicationMid && offer.audioMid && offer.audioCodec);
  assert.equal(offer.localVideoIndex, 1);
  const gateway = new RTCPeerConnection({ codecs: {
    audio: [new RTCRtpCodecParameters({ mimeType: `audio/${offer.audioCodec!.name}`, clockRate: offer.audioCodec!.clockRate, channels: offer.audioCodec!.channels, payloadType: offer.audioCodec!.payloadType })],
    video: [h264(offer.payloadType, offer.parameters)] } });
  let gotVideo = false, opened = false;
  gateway.onTrack.subscribe(track => { if (track.kind === "video") track.onReceiveRtp.subscribe(() => { gotVideo = true; }); });
  gateway.onDataChannel.subscribe(c => { c.onopen = () => { opened = true; }; if (c.readyState === "open") opened = true; });
  try {
    await gateway.setRemoteDescription(new RTCSessionDescription(offer.sdp, "offer"));
    await gateway.setLocalDescription(await gateway.createAnswer());
    await gathered(gateway);
    const wire = doorbellRtcAnswer(offer, gateway.localDescription!.sdp);
    const shape = e10SdpShape(wire);
    assert.match(shape, /bundle=0\+1\+2/, shape);
    assert.match(shape, /\[audio port0=false.*recvonly/, shape);
    await camera.setRemoteDescription(new RTCSessionDescription(wire, "answer"));
    const ok = await new Promise<boolean>(r => {
      const t = setTimeout(() => r(false), 15000);
      const i = setInterval(() => {
        try { videoTx.sender.sendRtp(Buffer.from([0x80, 96, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0x65, 0x88])); } catch { /* not ready */ }
        if (channel.readyState === "open" && gotVideo) { clearInterval(i); clearTimeout(t); r(true); }
      }, 100);
    });
    assert.ok(ok, `channel=${channel.readyState} video=${gotVideo} gw=${gateway.connectionState}`);
  } finally { await gateway.close(); await camera.close(); }
});
