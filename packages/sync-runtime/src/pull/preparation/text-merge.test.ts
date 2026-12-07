import { expect, it } from "vitest";
import { initSync, wasmBase64 } from "../../wasm/bindings.js";
import { wasmRuntime } from "../../wasm/runtime";

it("distinguishes empty output from invalid UTF-8 and preserves BOM bytes across Wasm", () => {
  const { mergePendingBytes } = wasmRuntime();
  const note = new TextEncoder().encode("note");
  const empty = new Uint8Array();
  const bom = Uint8Array.of(0xef, 0xbb, 0xbf);
  expect(mergePendingBytes(note, empty, note)).toEqual(empty);
  expect(mergePendingBytes(note, Uint8Array.of(0xff), note)).toBeUndefined();
  expect(mergePendingBytes(empty, bom, empty)).toEqual(bom);
});

it("rejects dense edits without retaining large line buffers in Wasm", () => {
  const { memory } = initSync({ module: Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0)) });
  const encode = (text: string) => new TextEncoder().encode(text);
  const base = "a\n".repeat(500_000);
  const before = memory.buffer.byteLength;
  expect(wasmRuntime().mergePendingBytes(encode(base), encode(base + "local"), encode(base + "remote"))).toBeUndefined();
  expect(memory.buffer.byteLength - before).toBeLessThan(8 * 1024 * 1024);
});
