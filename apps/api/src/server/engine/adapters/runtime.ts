import { createHash } from "node:crypto";
import type { EngineRuntime } from "../application/ports/runtime";

export const systemRuntime: EngineRuntime = {
  createSha256: () => createHash("sha256"),
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  scheduleTimer(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
  reportError: (message, context) => console.error(message, context),
  logInfo: (message, context) => console.info(message, context),
};
