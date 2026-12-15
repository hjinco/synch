import { vi } from "vitest";

// Reload the Wasm bindings and test fixture hooks for each file in a reused worker.
vi.resetModules();
vi.useRealTimers();
