/**
 * LOCAL EXPERIMENT (E10 quality): observe the E10's own data channel and, when opted in,
 * send one live-quality request using the recorder's existing command layout.
 *
 * Isolation: nothing here throws into the video call. Channel errors, closes and bad
 * replies are logged and the probe stops. Logs are value-free: labels, sizes, framing
 * markers, command numbers and JSON key names only. No account, serial or payload values.
 */
import type { RTCDataChannel } from "werift";
import { nvrHeartbeat, nvrPackets } from "./nvr-protocol.js";
import { nvrLiveCommand } from "./nvr-live-control-protocol.js";

const MAX_LOGGED_MESSAGES = 40;
const LOCAL_CHANNEL_DELAY_MS = 4000;
const KEY_PATTERN = /^[A-Za-z0-9_]{1,40}$/;

/** Value-free description of one data-channel message. */
export function e10DataShape(data: unknown): string {
  if (typeof data === "string") return `kind=text bytes=${Buffer.byteLength(data)}${jsonShape(data)}`;
  if (!Buffer.isBuffer(data)) return "kind=other";
  const parts = [`kind=binary bytes=${data.length}`];
  let body = data;
  if (data.length >= 28 && data.toString("latin1", 0, 4) === "PTCS") {
    parts.push(`ptcs_type=${data[4]} ptcs_channel=${data[5]} ptcs_total=${data.readUInt32LE(12)} ptcs_index=${data.readUInt16LE(16)}`);
    body = data.subarray(28);
  }
  const at = body.length >= 16 && body.toString("latin1", 0, 4) === "XZYH" ? 0
    : body.length >= 36 && body.toString("latin1", 20, 24) === "XZYH" ? 20 : -1;
  if (at >= 0) {
    parts.push(`xzyh_at=${at} xzyh_cmd=${body.readUInt16LE(at + 4)} xzyh_len=${body.readUInt32LE(at + 6)} xzyh_seg=${body[at + 11]} xzyh_ch=${body[at + 12]}`);
    const payload = body.subarray(at + 16);
    if (payload.length > 0 && payload[0] === 0x7b) parts.push(jsonShape(payload.toString("utf8")).trim());
    else if (payload.length > 0) parts.push(`payload_bytes=${payload.length}`);
  } else if (body !== data) parts.push("xzyh=none");
  else parts.push(`head=${[...data.subarray(0, 4)].map(byte => byte >= 0x41 && byte <= 0x5a ? String.fromCharCode(byte) : ".").join("")}`);
  return parts.join(" ");
}

/** Command number and key names only; never values. */
function jsonShape(text: string): string {
  try {
    const value: unknown = JSON.parse(text.replace(/\0+$/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value)) return " json=other";
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => KEY_PATTERN.test(key)).slice(0, 12);
    const nested = ["payload", "data"].flatMap(name => {
      const inner = record[name];
      return inner && typeof inner === "object" && !Array.isArray(inner)
        ? [`${name}_keys=${Object.keys(inner).filter(key => KEY_PATTERN.test(key)).slice(0, 12).join(",") || "none"}`] : [];
    });
    const cmd = Number.isInteger(record.cmd) ? ` json_cmd=${record.cmd}` : "";
    const code = Number.isInteger(record.mIntRet) ? ` json_ret=${record.mIntRet}` : "";
    return ` json_keys=${keys.join(",") || "none"}${nested.length ? ` ${nested.join(" ")}` : ""}${cmd}${code}`;
  } catch { return " json=invalid"; }
}

export interface E10DataProbeOptions {
  readonly administrator: string;
  /** 0-4 sends one request; null only observes. */
  readonly quality: number | null;
  readonly log: (line: string) => void;
  readonly setTimer?: (callback: () => void, milliseconds: number) => { unref?: () => void };
}

/** One per E10 call. The session owns the peer; this owns only its timers and counters. */
export class E10DataProbe {
  readonly #options: E10DataProbeOptions;
  readonly #channels = new Map<string, RTCDataChannel>();
  #messages = 0;
  #videoStarted = false;
  #sent = false;
  #stopped = false;
  #localCreated = false;
  #outSequence = 0;
  #createLocal: (() => RTCDataChannel | null) | null = null;

  constructor(options: E10DataProbeOptions) {
    const quality = options.quality;
    this.#options = { ...options, quality: quality !== null && Number.isInteger(quality) && quality >= 0 && quality <= 4 ? quality : null };
  }

  get sent(): boolean { return this.#sent; }
  get messages(): number { return this.#messages; }

  #log(line: string): void { try { this.#options.log(line); } catch { /* logging must never affect video */ } }

  /** Attach a remote-announced or locally created channel. */
  attach(channel: RTCDataChannel, origin: "remote" | "local"): void {
    if (this.#stopped) return;
    const label = /^[A-Za-z0-9_-]{1,40}$/.test(channel.label) ? channel.label : "other";
    if (this.#channels.has(label) || this.#channels.size >= 8) { this.#log(`event=channel_ignored origin=${origin} label=${label}`); return; }
    this.#channels.set(label, channel);
    this.#log(`event=channel origin=${origin} label=${label} ordered=${channel.ordered} state=${channel.readyState}`);
    channel.onopen = () => { this.#log(`event=channel_open label=${label}`); this.#maybeSend(); };
    channel.onclose = () => { this.#log(`event=channel_close label=${label} messages=${this.#messages}`); this.#channels.delete(label); };
    channel.onerror = () => this.#log(`event=channel_error label=${label}`);
    channel.onmessage = event => {
      this.#messages++;
      if (this.#messages <= MAX_LOGGED_MESSAGES) {
        let shape: string;
        try { shape = e10DataShape(event.data); } catch { shape = "kind=unparsed"; }
        this.#log(`event=message label=${label} n=${this.#messages} ${shape}`);
      } else if (this.#messages % 500 === 0) this.#log(`event=message_count label=${label} n=${this.#messages}`);
    };
    if (channel.readyState === "open") this.#maybeSend();
  }

  /** Called once the call's first picture is out. A missing remote channel gets one local fallback. */
  firstVideo(createLocal: () => RTCDataChannel | null): void {
    if (this.#stopped || this.#videoStarted) return;
    this.#videoStarted = true;
    this.#createLocal = createLocal;
    this.#maybeSend();
    if (this.#options.quality === null) return;
    const timer = (this.#options.setTimer ?? ((callback, ms) => setTimeout(callback, ms)))(() => this.#fallback(), LOCAL_CHANNEL_DELAY_MS);
    timer.unref?.();
  }

  #fallback(): void {
    if (this.#stopped || this.#sent || this.#localCreated || this.#channels.size > 0 || !this.#createLocal) return;
    this.#localCreated = true;
    try {
      const channel = this.#createLocal();
      if (!channel) { this.#log("event=local_channel_unavailable"); return; }
      this.attach(channel, "local");
    } catch { this.#log("event=local_channel_failed"); }
  }

  #target(): RTCDataChannel | null {
    const preferred = this.#channels.get("WebrtcDataChannel");
    if (preferred?.readyState === "open") return preferred;
    for (const channel of this.#channels.values()) if (channel.readyState === "open" && channel.ordered) return channel;
    return null;
  }

  #maybeSend(): void {
    if (this.#stopped || this.#sent || !this.#videoStarted || this.#options.quality === null) return;
    const channel = this.#target();
    if (!channel) return;
    this.#sent = true;
    try {
      channel.send(nvrHeartbeat());
      const packet = nvrLiveCommand(this.#options.administrator, 1, 0, { kind: "quality", value: this.#options.quality, sensor: 0 });
      const packets = nvrPackets(packet, this.#outSequence++ % 65536, Date.now());
      packet.fill(0);
      for (const part of packets) channel.send(part);
      this.#log(`event=quality_sent value=${this.#options.quality} packets=${packets.length}`);
    } catch { this.#log("event=quality_send_failed"); }
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#log(`event=summary channels=${this.#channels.size} messages=${this.#messages} quality_sent=${this.#sent} local_channel=${this.#localCreated}`);
    this.#channels.clear();
  }
}

const SAFE_ATTRIBUTE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Value-free SDP layout: per section the media kind, whether the port is zero, the mid,
 * the DTLS setup role, the candidate count and the sorted attribute NAMES only.
 * No ufrag, password, fingerprint, address, port number or codec parameter is included.
 */
export function e10SdpShape(sdp: string): string {
  const sections: string[][] = [[]];
  for (const line of sdp.split(/\r?\n/).filter(Boolean)) {
    if (line.startsWith("m=")) sections.push([line]); else sections.at(-1)!.push(line);
  }
  const names = (lines: string[]) => [...new Set(lines.filter(l => l.startsWith("a=")).map(l => l.slice(2).split(/[:\s]/)[0]!)
    .filter(name => SAFE_ATTRIBUTE.test(name)))].sort();
  const session = sections[0]!;
  const bundle = session.find(l => l.startsWith("a=group:BUNDLE "))?.split(" ").slice(1) ?? [];
  const mid = (lines: string[]) => lines.find(l => l.startsWith("a=mid:"))?.slice(6) ?? "none";
  const safeMid = (value: string) => /^[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "other";
  const parts = [`session_attrs=${names(session).join(",") || "none"} bundle=${bundle.map(safeMid).join("+") || "none"}`];
  for (const section of sections.slice(1)) {
    const head = section[0]!.split(" ");
    const setup = section.find(l => l.startsWith("a=setup:"))?.slice(8);
    const proto = /^[A-Z/]{3,24}$/.test(head[2] ?? "") ? head[2] : "other";
    parts.push(`[${head[0]!.slice(2)} port0=${head[1] === "0"} proto=${proto} mid=${safeMid(mid(section))} setup=${setup && /^(actpass|active|passive|holdconn)$/.test(setup) ? setup : "none"} candidates=${section.filter(l => l.startsWith("a=candidate:")).length} attrs=${names(section).join(",") || "none"}]`);
  }
  return parts.join(" ");
}

/**
 * Process-wide fallback: the first data-channel call that ends before any picture switches the
 * experiment off until the add-on restarts, so ordinary video resumes on the next call.
 */
export const e10DataCircuit = {
  tripped: false,
  trip(): boolean { const first = !this.tripped; this.tripped = true; return first; },
};
