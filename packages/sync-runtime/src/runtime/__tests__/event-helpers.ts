import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { eventIO } from "../event-io";
import { syncStateCoordinator } from "../../state/coordination";
import { wasmRuntime } from "../../wasm/runtime";
import { wasmPath } from "../../rules/wasm-path";
import { testEvents, type LocalEventDeps } from "../../test-support/events";

export function createRecorder(
  store: NonNullable<ReturnType<LocalEventDeps["getSyncStore"]>>,
  options: Partial<LocalEventDeps> = {},
) {
  return testEvents({
    getSyncStore: () => store,
    contentRuntime: options.contentRuntime ?? createTestContentRuntime(),
    getRemoteVaultKey: () => TEST_VAULT_KEY,

    ...options,
  });
}

export { TEST_VAULT_KEY };

export {
  decryptPendingMetadata,
  encryptTestMetadata,
  putTestBaseBlob,
} from "../../test-support/fixtures/sync";

// A suppressed pull observation still claims the path and its owner while
// reading. Exercise that real contention without committing another mutation.
export async function observePath(
  store: NonNullable<ReturnType<LocalEventDeps["getSyncStore"]>>, path: string,
  read: () => Promise<void> = async () => {},
) {
  const contentRuntime = createTestContentRuntime();
  try {
    const io = eventIO({
      getRemoteVaultKey: () => TEST_VAULT_KEY, contentRuntime,
      eventGate: { isSuppressed: () => true },
    }, store, null, async () => { await read(); return null; });
    await wasmRuntime().observeChange(syncStateCoordinator(store), io, wasmPath(path), { operation: "pull" }, true);
  } finally {
    await contentRuntime.dispose();
  }
}
