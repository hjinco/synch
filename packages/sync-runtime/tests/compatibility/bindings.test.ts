import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import type { SyncRuntime as WasmRuntime } from "../../src/wasm/bindings.js";
import type { SyncRuntime } from "@synch/sync-runtime";

it("exports only application operations on the generated runtime", () => {
  type Operations = Exclude<keyof WasmRuntime, "free" | typeof Symbol.dispose>;
  expectTypeOf<Operations>().toEqualTypeOf<keyof SyncRuntime>();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["function", "constructor"])("loads the embedded module once on first %s use", async first => {
  vi.resetModules();
  const decode = vi.spyOn(globalThis, "atob");
  const { isImagePath } = await import("@synch/sync-runtime/rules");
  const { testSessionRuntime } = await import("../support/platform");
  expect(decode).not.toHaveBeenCalled();

  if (first === "function") expect(isImagePath("photo.png")).toBe(true);
  const runtime = testSessionRuntime();
  await runtime.dispose();
  expect(isImagePath("note.md")).toBe(false);
  expect(decode).toHaveBeenCalledTimes(1);
});

it("matches the persisted Rust record and omits absent IndexedDB keys", async () => {
  const { default: stored } = await import("../fixtures/entry-record.json");
  const { createEmptyEntryRecord, countEntryProgress } = await import("@synch/sync-runtime/store");
  type EntryRecord = ReturnType<typeof createEmptyEntryRecord>;
  expectTypeOf(stored).toMatchTypeOf<EntryRecord>();
  expectTypeOf<keyof EntryRecord>().toEqualTypeOf<Exclude<keyof typeof stored, "legacy"> | "localPathKey">();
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
