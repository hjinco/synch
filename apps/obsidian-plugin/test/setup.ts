import { webcrypto } from "node:crypto";

import "fake-indexeddb/auto";
import { installObsidianDom } from "../src/test-support/obsidian-dom";

if (typeof document !== "undefined") {
  Object.assign(window, { activeDocument: document, activeWindow: window });
  installObsidianDom();
}

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });
}

if (!("window" in globalThis)) {
  Object.defineProperty(globalThis, "window", {
    value: globalThis,
    configurable: true,
  });
}
