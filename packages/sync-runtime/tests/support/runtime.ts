import { createEngineHost } from "../../src/engine";
import {
  runtimeBudget,
  SyncContentRuntime as Content,
  type SyncContentRuntimeOptions,
} from "../../src/content/runtime";
import type { SyncEngineDeps } from "../../src/host/platform";
import { SharedBudget, SyncRuntime, hashLocalFile } from "../wasm/bindings.js";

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
    return hashLocalFile(
      testBudget(this),
      {
        hashListed: async () => {
          const bytes = await readBytes();
          if (bytes.buffer.byteLength > size) throw new Error("File exceeds its reservation");
          return (await this.hashAndReturnBytes(bytes)).hash;
        },
      },
      size,
    );
  }
}

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { host, content } = createEngineHost(deps, SyncContentRuntime);
  return new SyncRuntime(host, testBudget(content));
}
