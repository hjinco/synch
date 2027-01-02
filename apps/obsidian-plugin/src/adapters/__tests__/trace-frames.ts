import { expect } from "bun:test";

export function traceFrames(bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  expect(new TextDecoder().decode(bytes.slice(0, 8))).toBe("SYNCTRCE");
  expect(data.getUint32(8, true)).toBe(2);
  let offset = 16;
  const frames = Array.from({ length: data.getUint32(12, true) }, () => {
    const durable = data.getUint8(offset) === 1;
    const length = data.getUint32(offset + 1, true);
    offset += 5;
    const frame = bytes.subarray(offset, offset + length);
    offset += length;
    return { bytes: frame, durable };
  });
  expect(offset).toBe(bytes.length);
  return frames;
}
