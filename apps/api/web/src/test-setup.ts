import { afterEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";

// jsdom has no layout engine or media queries. Portalled Fluid menus use both.
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    media,
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  }),
});
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

// Base UI waits for active CSS animations before returning focus to a trigger.
Element.prototype.getAnimations = () => [];
