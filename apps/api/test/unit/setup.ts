import { vi } from "vitest";

// Reuse Node workers without sharing mocked imports, clocks or globals across files.
vi.resetModules();
vi.useRealTimers();
vi.unstubAllGlobals();
vi.unstubAllEnvs();
