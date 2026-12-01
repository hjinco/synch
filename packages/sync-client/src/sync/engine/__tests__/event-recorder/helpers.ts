import { createTestContentRuntime } from "../../../../test-support/content-runtime";
import { TEST_VAULT_KEY } from "../../../../test-support/sync-fixtures";
import { SyncEventRecorder, type SyncEventRecorderDeps } from "../../event-recorder";

export function createRecorder(
  store: NonNullable<ReturnType<SyncEventRecorderDeps["getSyncStore"]>>,
  options: Partial<SyncEventRecorderDeps> = {},
) {
  return new SyncEventRecorder({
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
} from "../../../../test-support/sync-fixtures";
