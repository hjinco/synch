import { expect, it, vi } from "vitest";
import { hostTimers } from "./timers";

it("keeps sync timers on the main window when a popout is active", ({ onTestFinished }) => {
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const main = { setTimeout: vi.fn(), clearTimeout: vi.fn() };
  vi.stubGlobal("window", main);
  vi.stubGlobal("activeWindow", {});
  expect(hostTimers()).toBe(main);
});
