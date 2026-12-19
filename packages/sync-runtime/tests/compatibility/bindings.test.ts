import { afterEach, expect, expectTypeOf, it, onTestFinished, vi } from "bun:test";
import type { SyncRuntime as WasmRuntime } from "../../src/wasm/bindings.js";
import type { SyncRuntime } from "@synch/sync-runtime";
import type { SyncEngine } from "@synch/sync-runtime/testing";

it("keeps individual scan and transfer steps internal to the engine", () => {
  type Internal = "reconcileOnce" | "hasPendingMutations" | "waitForSyncWork" | "notifyLocalChange";
  expectTypeOf<Extract<keyof SyncRuntime, Internal>>().toEqualTypeOf<never>();
});

it("covers the generated engine operations", () => {
  type Operations = Exclude<keyof WasmRuntime, "free" | typeof Symbol.dispose>;
  expectTypeOf<Operations>().toEqualTypeOf<keyof SyncEngine>();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["function", "constructor"])("loads the embedded module once on first %s use", async first => {
  vi.resetModules();
  const bytes = Uint8Array as Uint8ArrayConstructor & { fromBase64(text: string): Uint8Array };
  const decode = vi.spyOn(bytes, "fromBase64");
  const { isImagePath } = await import("@synch/sync-runtime/rules");
  const { testSessionRuntime } = await import("../support/platform");
  expect(decode).not.toHaveBeenCalled();

  if (first === "function") expect(isImagePath("photo.png")).toBe(true);
  const runtime = testSessionRuntime();
  await runtime.dispose();
  expect(isImagePath("note.md")).toBe(false);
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

it("matches the persisted Rust record and omits absent IndexedDB keys", async () => {
  const { default: stored } = await import("../fixtures/entry-record.json");
  const { createEmptyEntryRecord, countEntryProgress } = await import("@synch/sync-runtime/store");
  type EntryRecord = ReturnType<typeof createEmptyEntryRecord>;
  expectTypeOf(stored).toMatchTypeOf<EntryRecord>();
  type OptionalV3 = "remoteV3" | "baseV3" | "localV3" | "pendingV3" | "pendingBaseV3";
  expectTypeOf<keyof EntryRecord>().toEqualTypeOf<Exclude<keyof typeof stored, "legacy"> | "localPathKey" | OptionalV3>();
  expect(countEntryProgress([stored]).totalEntries).toBe(1);
  const columns = Object.keys(stored).filter(key => key !== "legacy" && key !== "remotePathKey");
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
