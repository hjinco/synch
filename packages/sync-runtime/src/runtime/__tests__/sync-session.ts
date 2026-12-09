import type { TestCommit } from "./helpers";
import { onTestFinished, vi } from "vitest";
import type { SyncConflictPolicy } from "../../rules/types";
import { encryptedBlobs, remotePages, type createVaultAdapter } from "../../test-support/scenarios/pull";
import type { SyncRealtimeSession } from "../../test-support/remote/session-contracts";
import { SyncBlobClient } from "../../remote/transfer/blob-client";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import type { SyncStore } from "../../store/ports";
import { testPlatform } from "../../test-support/platform";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { createSyncRuntime } from "../host";
import { createPushSession } from "./helpers";

type SessionOptions = {
  diagnostics?: InMemorySyncDiagnostics;
  maxBytesInFlight?: number;
  uploadBlob?: SyncBlobClient["uploadBlob"];
  policy?: SyncConflictPolicy;
};

export async function syncOnce(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  blobs: Record<string, string | Uint8Array>,
  session: SyncRealtimeSession,
  {
    uploadBlob,
    policy,
    maxBytesInFlight,
    diagnostics = new InMemorySyncDiagnostics("test"),
  }: SessionOptions = {},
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
  const getConflictPolicy = policy === undefined ? undefined : vi.fn(() => policy);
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
      getConflictPolicy,
      notifySyncConflict: conflict,
      notifyRollbackDetected: rollback,
    }),
  );
  onTestFinished(() => runtime.dispose());
  runtime.setStore(store);
  await runtime.startAutoSync();
  await runtime.syncNow();
  return { runtime, errors, rollback, conflict, diagnostics, download, upload, getConflictPolicy };
}

type Changes = Parameters<typeof remotePages>[0][number]["changes"];

type PageOptions = SessionOptions & {
  commit?: TestCommit;
  binary?: Record<string, Uint8Array>;
};

export function syncPage(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  cursor: number,
  changes: Changes,
  options?: PageOptions,
) {
  return syncPages(store, vault, cursor, [changes], options);
}

export async function syncPages(
  store: SyncStore,
  vault: ReturnType<typeof createVaultAdapter>,
  cursor: number,
  pages: Changes[],
  { commit, binary, ...options }: PageOptions = {},
) {
  const blobs: Record<string, string | Uint8Array> = { ...binary };
  for (const change of pages.flat()) {
    if (change.blobId && change.text !== undefined) blobs[change.blobId] = change.text;
  }
  const session = await remotePages(pages.map((changes) => ({ cursor, changes })));
  return syncOnce(
    store,
    vault,
    blobs,
    {
      ...(commit ? createPushSession(commit) : session),
      serverCursor: cursor,
      async listEntryStates(request) {
        if (request.sinceCursor < cursor) return session.listEntryStates(request);
        return {
          targetCursor: request.sinceCursor,
          totalEntries: 0,
          hasMore: false,
          nextAfter: null,
          entries: [],
        };
      },
    },
    options,
  );
}
