import { testScan, type ScanDeps } from "../../test-support/operations";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";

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
  store: NonNullable<ReturnType<ScanDeps["getSyncStore"]>>,
  options: Partial<ScanDeps> & Pick<ScanDeps, "scanner">,
) {
  return testScan({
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
} from "../../test-support/fixtures/sync";

export function scanFiles(
  ...files: Awaited<ReturnType<ScanDeps["scanner"]["listFiles"]>>
) {
  return { listFiles: async () => files };
}
