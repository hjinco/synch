import { afterEach, expect, expectTypeOf, it, onTestFinished, vi } from "bun:test";

afterEach(() => {
  vi.restoreAllMocks();
});

function trackWasmDecoding() {
  vi.resetModules();
  const bytes = Uint8Array as Uint8ArrayConstructor & { fromBase64(text: string): Uint8Array };
  return vi.spyOn(bytes, "fromBase64");
}

it("displays progress without initializing Wasm", async () => {
  const decode = trackWasmDecoding();
  const { getUserVisibleSyncDisplayPercent: display } = await import("@synch/sync-runtime");
  const counts = { completedEntries: 2, totalEntries: 3 };
  expect(display("syncing", counts)).toBe(66);
  expect(display("syncing", { ...counts, direction: "pull", totalKnown: false })).toBe(0);
  expect(display("up_to_date", { completedEntries: 0, totalEntries: 0 })).toBe(100);
  expect(display("offline")).toBe(0);
  expect(decode).not.toHaveBeenCalled();
});

it.each(["function", "constructor"])("loads the embedded module once on first %s use", async first => {
  const decode = trackWasmDecoding();
  const { isImagePath } = await import("@synch/sync-runtime/rules");
  const { SyncRuntime } = await import("@synch/sync-runtime");
  const { testPlatform } = await import("../support/platform");
  expect(decode).not.toHaveBeenCalled();

  if (first === "function") expect(isImagePath("photo.png")).toBe(true);
  const runtime = new SyncRuntime(testPlatform());
  await runtime.dispose();
  expect(isImagePath("note.md")).toBe(false);
  expect(decode).toHaveBeenCalledTimes(1);
});

it("shares one Wasm instance between the test runtime and crypto fixtures", async () => {
  const decode = trackWasmDecoding();
  const { createEmptyEntryRecord } = await import("@synch/sync-runtime/testing");
  const { encryptSyncBlob } = await import("@synch/sync-runtime/testing/crypto");
  createEmptyEntryRecord("note");
  await encryptSyncBlob(new Uint8Array(32), Uint8Array.of(1), { blobId: "blob" });
  expect(decode).toHaveBeenCalledTimes(1);
});

it("loads the embedded module once on webviews without Uint8Array.fromBase64", async () => {
  vi.resetModules();
  const native = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64")!;
  onTestFinished(() => { Object.defineProperty(Uint8Array, "fromBase64", native); });
  Object.defineProperty(Uint8Array, "fromBase64", { value: undefined });
  const decode = vi.spyOn(globalThis, "atob");
  const { isImagePath } = await import("@synch/sync-runtime/rules");
  expect(decode).not.toHaveBeenCalled();
  expect(isImagePath("photo.png")).toBe(true);
  expect(isImagePath("note.md")).toBe(false);
  expect(decode).toHaveBeenCalledTimes(1);
});

it("rejects a budget from a different Wasm instance without taking ownership", async () => {
  const { SyncContentRuntime } = await import("@synch/sync-runtime/content");
  const { createSyncEngine } = await import("@synch/sync-runtime/testing");
  const { testPlatform } = await import("../support/platform");
  const contentRuntime = new SyncContentRuntime();
  const dispose = vi.spyOn(contentRuntime, "dispose");
  try {
    expect(() => createSyncEngine(testPlatform({ contentRuntime }))).toThrow("Expected a test runtime budget");
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    await contentRuntime.dispose();
  }
});

it("matches the persisted Rust record and omits absent IndexedDB keys", async () => {
  const { default: stored } = await import("../fixtures/entry-record.json");
  const { createEmptyEntryRecord } = await import("@synch/sync-runtime/testing");
  const { countEntryProgress } = await import("@synch/sync-runtime/store");
  type EntryRecord = ReturnType<typeof createEmptyEntryRecord>;
  expectTypeOf(stored).toMatchTypeOf<EntryRecord>();
  type OptionalV3 = "remoteV3" | "baseV3" | "localV3" | "pendingV3" | "pendingBaseV3";
  expectTypeOf<keyof EntryRecord>().toEqualTypeOf<Exclude<keyof typeof stored, "legacy"> | "localPathKey" | OptionalV3>();
  expect(countEntryProgress([stored]).totalEntries).toBe(1);
  // Legacy stores wrote null for every absent pending field.
  const columns = Object.keys(stored).filter(key =>
    key !== "legacy" && key !== "remotePathKey" && !key.startsWith("pending"));
  const empty = createEmptyEntryRecord("a");
  expect(Object.keys(empty).sort()).toEqual(columns.sort());
  expect(empty).not.toHaveProperty("remotePathKey");
  expect(empty).not.toHaveProperty("localPathKey");
});

it("rejects malformed identifiers before UTF-16 replacement can redirect a request", async () => {
  const { blobPath, socketUrl } = await import("../../src/wasm/bindings.js");
  expect(() => blobPath("vault", "\uD800")).toThrow(URIError);
  expect(() => socketUrl("https://example.test", "\uDC00")).toThrow(URIError);
});
