import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { recordDuringPull, type LocalEventDeps } from "../local-events";
import { testEvents } from "../../test-support/events";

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
    await recordDuringPull({
      getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY, contentRuntime,
      eventGate: { isSuppressed: () => true },
    }, path, async () => { await read(); return null; });
  } finally {
    await contentRuntime.dispose();
  }
}
