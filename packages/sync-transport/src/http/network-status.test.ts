import { afterEach, expect, it, vi } from "bun:test";
import { isBrowserOffline, isOffline } from "./network-status";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [undefined, false],
  [{}, false],
  [{ onLine: true }, false],
  [{ onLine: false }, true],
  [{ onLine: 0 }, false],
] as const)("checks for an explicit offline signal from %o", (navigator, expected) => {
  vi.stubGlobal("navigator", navigator);
  expect(isBrowserOffline()).toBe(expected);
  expect(isOffline(() => !expected)).toBe(!expected);
});
