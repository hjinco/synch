import { expect, it } from "bun:test";
import { roundTripTraceSegment, traceEvents } from "./bindings.js";
import fixture from "../../../../crates/sync-trace/src/fixture.json";

it("preserves the Rust trace fixture across Wasm, including integers above 2^53", () => {
  const bytes = Uint8Array.from(fixture);
  expect(roundTripTraceSegment(bytes)).toEqual(bytes);
  expect(traceEvents(bytes, 4)[1].event).toMatchObject({
    host: { arm: { registration: "18446744073709551614" } },
  });
  expect(() => roundTripTraceSegment(bytes.slice(0, -1))).toThrow();
  const unsupported = bytes.slice();
  unsupported[0] = 255;
  expect(() => roundTripTraceSegment(unsupported)).toThrow("Unsupported trace format");
});

it("seals real runtime decisions without a host write and releases the reader on stop", async () => {
  const { createSyncEngine, createTestSyncStore } = await import("../support");
  const { testPlatform } = await import("../support/platform");
  const { traceRange, TraceArchive, replayTrace, traceEvidence } = await import("./bindings.js");
  const engine = createSyncEngine(testPlatform());
  const session = new Uint8Array(16).fill(7);
  const version = Uint32Array.of(1, 2, 3);
  engine.setRecording(false);
  expect(engine.openTrace(session, version, false)).toBeUndefined();
  engine.setRecording(true);
  const source = engine.openTrace(session, version, false)!;
  expect(engine.openTrace(session, version, false)).toBeUndefined();
  const detached = source.epoch();
  await engine.attachVault(createTestSyncStore(), "vault-1");
  const epoch = source.epoch();
  expect(detached).not.toBe(epoch);
  source.snapshot(detached, "stale.md", "attachment", "mtime");
  const path = "personal/secret-image.jpg";
  source.snapshot(epoch, path, "attachment", "ctime");
  source.snapshot(epoch, path, "upload", "content");
  source.snapshot(epoch, path, "unknown", "content");
  source.snapshot(epoch, path, "attachment", "unknown");
  expect(await source.signal()).toBe(1);
  const ready = source.signal();
  source.seal();
  expect(await ready).toBe(2);
  const bytes = source.take()!;
  expect(bytes.byteLength).toBeLessThan(64 * 1024);
  const events = JSON.parse(traceEvidence(bytes));
  expect(events).toHaveLength(2);
  expect(events[0][1].path).toBe(events[1][1].path);
  expect(events[0][1].detail.local.snapshot).toEqual({ stage: "attachment", check: "creation-time", same_content: true });
  expect(events[1][1].detail.local.snapshot).toEqual({ stage: "upload", check: "content", same_content: false });
  expect(new TextDecoder().decode(bytes)).not.toContain("secret-image");
  expect(traceRange(bytes).session).toBe("07".repeat(16));
  engine.setRecording(false);
  source.snapshot(epoch, path, "attachment", "mtime");
  expect(await source.signal()).toBe(2);
  const closed = source.take()!;
  expect(JSON.parse(traceEvidence(closed))).toEqual([]);
  expect(traceRange(closed).closed).toBe(true);
  expect(await source.signal()).toBe(0);
  const archive = new TraceArchive();
  archive.append(bytes, true);
  archive.append(closed, false);
  expect(replayTrace(archive.finish())).toBeGreaterThan(0);
  source.free();
  await engine.dispose();
});
