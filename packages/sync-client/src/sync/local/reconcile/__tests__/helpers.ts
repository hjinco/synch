import { SyncEngine } from "@synch/sync-engine";
import { createTestContentRuntime } from "../../../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../../../test-support/fixtures/sync";
import { SyncLocalReconcileService, type SyncLocalReconcileServiceDeps } from "../reconcile";

export function localFile(path: string, bytes: Uint8Array) {
  return {
    path,
    mtime: 10,
    size: bytes.byteLength,
    async readBytes() {
      return bytes;
    },
  };
}

export function createReconcileService(
  store: NonNullable<ReturnType<SyncLocalReconcileServiceDeps["getSyncStore"]>>,
  options: Partial<SyncLocalReconcileServiceDeps> & Pick<SyncLocalReconcileServiceDeps, "scanner">,
) {
  return new SyncLocalReconcileService({
    engine: options.engine ?? new SyncEngine(),
    getSyncStore: () => store,
    contentRuntime: options.contentRuntime ?? createTestContentRuntime(),
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    shouldSyncPath: () => true,
    ...options,
  });
}

export { TEST_VAULT_KEY };

export {
  decryptPendingMetadata,
  encryptTestMetadata,
  putTestBaseBlob,
} from "../../../../test-support/fixtures/sync";

export function scanFiles(
  ...files: Awaited<ReturnType<SyncLocalReconcileServiceDeps["scanner"]["listFiles"]>>
) {
  return { listFiles: async () => files };
}
