import { onTestFinished, vi } from "vitest";
import type { SyncConflictPolicy } from "../../rules/types";
import { encryptedBlobs, remotePages, type createVaultAdapter } from "../../test-support/scenarios/pull";
import type { SyncRealtimeSession } from "../../realtime-contracts";
import { SyncBlobClient } from "../../remote/transfer/blob-client";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import type { SyncStore } from "../../store/ports";
import { testPlatform } from "../../test-support/platform";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { createSyncRuntime } from "../host";

type SessionOptions = {
  maxBytesInFlight?: number;
  uploadBlob?: SyncBlobClient["uploadBlob"];
  policy?: SyncConflictPolicy;
};

export async function syncOnce(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string>,
  session: SyncRealtimeSession,
  { uploadBlob, policy, maxBytesInFlight }: SessionOptions = {},
) {
  const downloads = await encryptedBlobs(blobs);
  const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
  const upload = vi
    .spyOn(SyncBlobClient.prototype, "uploadBlob")
    .mockImplementation(uploadBlob ?? (async () => {}));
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
  const conflict = vi.fn();
  const diagnostics = new InMemorySyncDiagnostics("test");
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
      maxBytesInFlight,
      diagnostics,
      getConflictPolicy: policy === undefined ? undefined : () => policy,
      notifySyncConflict: conflict,
      notifyRollbackDetected: rollback,
    }),
  );
  onTestFinished(() => runtime.dispose());
  runtime.setStore(store);
  await runtime.startAutoSync();
  await runtime.syncNow();
  return { runtime, errors, rollback, conflict, diagnostics, download, upload };
}

type Changes = Parameters<typeof remotePages>[0][number]["changes"];

export function syncPage(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  cursor: number,
  changes: Changes,
  policy?: SyncConflictPolicy,
) {
  return syncPages(store, vault, cursor, [changes], { policy });
}

export async function syncPages(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  cursor: number,
  pages: Changes[],
  options: SessionOptions = {},
) {
  const blobs: Record<string, string> = {};
  for (const change of pages.flat()) {
    if (change.blobId && change.text !== undefined) blobs[change.blobId] = change.text;
  }
  const session = await remotePages(pages.map((changes) => ({ cursor, changes })));
  return syncOnce(
    store,
    vault,
    blobs,
    {
      ...session,
      serverCursor: cursor,
      async listEntryStates(request) {
        if (request.sinceCursor < cursor) return session.listEntryStates(request);
        return { targetCursor: cursor, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
      },
    },
    options,
  );
}
