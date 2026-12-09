import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["function", "constructor"])("loads the embedded module once on first %s use", async first => {
  vi.resetModules();
  const decode = vi.spyOn(globalThis, "atob");
  const { isImagePath } = await import("./rules");
  const { ByteBudget } = await import("./bindings.js");
  expect(decode).not.toHaveBeenCalled();

  if (first === "function") expect(isImagePath("photo.png")).toBe(true);
  const budget = new ByteBudget(1024);
  budget.free();
  expect(isImagePath("note.md")).toBe(false);
  expect(decode).toHaveBeenCalledTimes(1);
});
