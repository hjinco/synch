import { createEngineHost } from "../../src/engine";
import { runtimeBudget, SyncContentRuntime as Content, type SyncContentRuntimeOptions } from "../../src/content/runtime";
import type { SyncEngineDeps as PlatformDeps } from "../../src/host/platform";
import { SharedBudget, SyncRuntime, hashLocalFile } from "../wasm/bindings.js";

export type SchedulerNotice =
  | { type: "connection_state_changed"; state: "connecting" | "live" | "reconnecting" }
  | { type: "retry_scheduled"; attempt: number; delayMs: number }
  | { type: "work_scheduled"; mode: "immediate" | "deferred" }
  | { type: "storage_quota_exceeded" }
  | { type: "installation_deferred"; reason: "unsupported_write" | "disk_full" | "buffer_unavailable" };

export interface SyncEngineDeps extends PlatformDeps {
  onSchedulerNotice?(notice: SchedulerNotice): void;
  onSyncStarted?(source: "startup" | "manual" | "periodic" | "snapshot_retry" | "local_change"): void;
}

export type SyncEngine = Omit<SyncRuntime, "free" | typeof Symbol.dispose>;

export function createBytesInFlightBudget(limit?: number, adaptiveMobile?: boolean) {
  return new SharedBudget(limit, adaptiveMobile);
}

// A wasm-bindgen handle belongs to the module that allocated it.
export function testBudget(content: Content): SharedBudget {
  const budget = content[runtimeBudget];
  if (!(budget instanceof SharedBudget)) throw new TypeError("Expected a test runtime budget");
  return budget;
}

export class SyncContentRuntime extends Content {
  constructor(options: SyncContentRuntimeOptions = {}) {
    super(options, SharedBudget);
  }

  async hashFile(size: number, readBytes: () => Promise<Uint8Array>) {
    return hashLocalFile(testBudget(this), {
      hashListed: async () => {
        const bytes = await readBytes();
        if (bytes.buffer.byteLength > size) throw new Error("File exceeds its reservation");
        return (await this.hashAndReturnBytes(bytes)).hash;
      },
    }, size);
  }
}

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { host, content } = createEngineHost(deps, SyncContentRuntime);
  return new SyncRuntime(host, testBudget(content));
}
