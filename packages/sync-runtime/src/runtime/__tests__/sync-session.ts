import { onTestFinished, vi } from "vitest";
import { encryptedBlobs, type createVaultAdapter } from "../../test-support/scenarios/pull";
import type { SyncRealtimeSession } from "../../realtime-contracts";
import { SyncBlobClient } from "../../remote/transfer/blob-client";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import type { SyncStore } from "../../store/ports";
import { testPlatform } from "../../test-support/platform";
import { createSyncRuntime } from "../host";

export async function syncOnce(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string>,
  session: SyncRealtimeSession,
) {
  const downloads = await encryptedBlobs(blobs);
  const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
  const upload = vi.spyOn(SyncBlobClient.prototype, "uploadBlob").mockResolvedValue(undefined);
  const download = vi
    .spyOn(SyncBlobClient.prototype, "downloadBlob")
    .mockImplementation(downloads.downloadBlob);
  onTestFinished(() => {
    open.mockRestore();
    upload.mockRestore();
    download.mockRestore();
  });
  const errors: unknown[] = [];
  const rollback = vi.fn();
  const runtime = createSyncRuntime(
    testPlatform({
      vaultAdapter: {
        ...vault,
        listFiles: async () =>
          Array.from(vault.files, ([path, bytes]) => ({
            path,
            size: bytes.byteLength,
            mtime: 1,
            readBytes: () => vault.readBytes(path),
          })),
      },
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      onSyncError: (error) => {
        errors.push(error);
      },
      notifyRollbackDetected: rollback,
    }),
  );
  onTestFinished(() => runtime.dispose());
  runtime.setStore(store);
  await runtime.startAutoSync();
  await runtime.syncNow();
  return { runtime, errors, rollback, download, upload };
}
