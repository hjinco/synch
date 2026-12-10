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
