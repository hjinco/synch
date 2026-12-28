import { Platform, type Plugin } from "obsidian";

// Keep in lockstep with sync_trace::archive::startup. A startup frame is
// always closed, contains at most 16 tags and can be read without Wasm.
const VERSION = 2;
const HEADER = 38;
const stages = ["opening", "engine-failed", "store-failed", "recovering", "recovery-failed", "ready", "recording-resumed"] as const;
export type Startup = typeof stages[number];

export function identity(plugin: Plugin) {
  const session = crypto.getRandomValues(new Uint8Array(16));
  const version = new Uint32Array(3);
  const parts = (plugin.manifest.version ?? "").split(".", 3);
  for (let i = 0; i < parts.length; i++) {
    const value = Number.parseInt(parts[i], 10);
    if (value >= 0 && value <= 0xffff_ffff) version[i] = value;
  }
  return { session, version, mobile: !!Platform.isMobile };
}

export function sessionId(bytes: Uint8Array) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export function startupFrame(plugin: Plugin, events: readonly Startup[]) {
  if (events.length === 0 || events.length > 16) throw new Error("Invalid startup range");
  const { session, version, mobile } = identity(plugin);
  const bytes = new Uint8Array(HEADER + events.length);
  const data = new DataView(bytes.buffer);
  bytes.set([83, 89, 78, 66]); // SYNB
  data.setUint32(4, VERSION, true);
  bytes.set(session, 8);
  version.forEach((part, i) => data.setUint32(24 + i * 4, part, true));
  bytes[36] = Number(mobile);
  bytes[37] = events.length;
  bytes.set(events.map(stage => stages.indexOf(stage)), HEADER);
  return bytes;
}

export function readStartup(bytes: Uint8Array) {
  if (bytes.length <= HEADER || bytes.length > HEADER + 16) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x53594e42 || view.getUint32(4, true) !== VERSION
    || bytes[36] > 1 || bytes[37] !== bytes.length - HEADER) return;
  const codes = bytes.subarray(HEADER);
  if (codes.some(code => code >= stages.length)) return;
  return {
    session: sessionId(bytes.subarray(8, 24)), after: "0", end: String(codes.length), closed: true,
    rows: Array.from(codes, (code, index) => ({
      sequence: String(index + 1), event: { host: { startup: stages[code] } },
    })),
  };
}

/** Fallback only when the Wasm module itself failed. This cannot export
 * unvalidated runtime chunks. The preview explicitly labels the subset. */
export function startupArchive(chunks: readonly { bytes: Uint8Array; durable: boolean }[]) {
  const frames = chunks.filter(chunk => readStartup(chunk.bytes));
  if (frames.length === 0 || frames.length > 4096) throw new Error("Missing startup frames");
  const output = new Uint8Array(16 + frames.reduce((n, frame) => n + 5 + frame.bytes.length, 0));
  output.set(new TextEncoder().encode("SYNCTRCE"));
  const view = new DataView(output.buffer);
  view.setUint32(8, VERSION, true);
  view.setUint32(12, frames.length, true);
  let offset = 16;
  for (const frame of frames) {
    output[offset] = Number(frame.durable);
    view.setUint32(offset + 1, frame.bytes.length, true);
    output.set(frame.bytes, offset + 5);
    offset += 5 + frame.bytes.length;
  }
  return output;
}
