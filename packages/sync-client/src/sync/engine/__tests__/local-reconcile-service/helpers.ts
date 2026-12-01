import { createTestContentRuntime } from "../../../../test-support/content-runtime";
import { TEST_VAULT_KEY } from "../../../../test-support/sync-fixtures";
import { SyncLocalReconcileService, type SyncLocalReconcileServiceDeps } from "../../local-reconcile-service";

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
} from "../../../../test-support/sync-fixtures";

export function scanFiles(
  ...files: Awaited<ReturnType<SyncLocalReconcileServiceDeps["scanner"]["listFiles"]>>
) {
  return { listFiles: async () => files };
}
