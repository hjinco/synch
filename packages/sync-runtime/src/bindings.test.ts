import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["function", "constructor"])("loads the embedded module once on first %s use", async first => {
  vi.resetModules();
  const decode = vi.spyOn(globalThis, "atob");
  const { isImagePath } = await import("./rules");
  const { testSessionRuntime } = await import("./test-support/platform");
  expect(decode).not.toHaveBeenCalled();

  if (first === "function") expect(isImagePath("photo.png")).toBe(true);
  const runtime = testSessionRuntime();
  await runtime.dispose();
  expect(isImagePath("note.md")).toBe(false);
  expect(decode).toHaveBeenCalledTimes(1);
});
