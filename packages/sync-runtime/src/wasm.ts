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

// One handle per runtime, shared by scheduled work, history and vault events.
export function lazyOperations() {
  let handle: bindings.Operations | undefined;
  return () => {
    const { Operations } = wasmRuntime();
    return handle ??= new Operations();
  };
}
