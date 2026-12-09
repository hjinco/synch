import * as bindings from "./bindings.js";

let initialized = false;

// Defer compilation until first use.
export function wasmRuntime() {
  if (!initialized) {
    bindings.initSync({ module: Uint8Array.from(atob(bindings.wasmBase64), char => char.charCodeAt(0)) });
    initialized = true;
  }
  return bindings;
}
