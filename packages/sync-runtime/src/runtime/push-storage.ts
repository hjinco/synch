import type { LocalFileStat, SyncedEntryMetadata } from "../entries";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { StageContentDeps, StagedUpload } from "../content-storage/stage";
import type { SyncCryptoContext } from "../crypto/crypto";
import type { SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import type { SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";

import type { PushIO } from "../wasm/push-ports";
import { isCurrentMutation } from "../store/mutation-version";
import { wasmPath } from "../rules/wasm-path";
import { SyncStateChangedError } from "../errors";
import { syncStateCoordinator, withSyncState } from "../state/concurrency/coordinator";
import { buildLocalFileUpsert } from "../state/mutation/build";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import { checkStoredLimit, fileSizes } from "../content-storage/sizes";
import { reserveContentUpload } from "../content-storage/stage";

export interface PushMutationDeps extends StageContentDeps {
  syncCryptoContext: StageContentDeps["syncCryptoContext"] & Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata">;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
  onConflict?: (event: PushConflictEvent) => void;
  now?: () => number;
}

interface LocalFileReader extends SyncVaultPathExclusions, SyncVaultPathAliases {
  readBytes(path: string): Promise<Uint8Array>;
  statFile?(path: string): Promise<LocalFileStat | null>;
  /** Optional size-only lookup used to reserve memory before readBytes starts. */
  getFileSize?(path: string): Promise<number>;
}

interface PushConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  originalPath: string;
  conflictPath: string | null;
}

export type SyncPushStore = Pick<SyncStore,
  "getCursor" | "setCursor" | "deferredFiles" | "getLocalStateByPath" | "listLocalStates" |
  "listRemoteStates" | "listBlockedDirtyEntriesByReason" | "listDirtyEntries" | "readPushEntries" | "commitPushEntries"
> & PushMutationStore;

type PushMutationStore = Pick<SyncStore,
  "getEntryById" | "getEntryByPath" | "getRemoteStateById" | "applyReconcileEntryUpdates" | "getLocalStateById" |
  "clearLocalState" | "clearDirtyEntryByMutationId" | "getDirtyEntryMutation" | "updateDirtyEntry"
>;

export interface FileHandle {
  mutation: PendingMutationRow;
  metadata?: SyncedEntryMetadata;
  plaintextBytes?: number | null;
  upload?: StagedUpload;
  verification?: { check(): void; dispose(): void };
}

export function metadata(file: FileHandle) {
  if (!file.metadata) throw new Error("Missing authenticated push metadata");
  return file.metadata;
}

// Only send the fields needed for decisions.
function mutationHeader({ mutationId, entryId, op, baseRevision, blobId, baseBlobId, hash, baseHash }: PendingMutationRow) {
  return { mutationId, entryId, op, baseRevision, blobId, baseBlobId, hash, baseHash };
}

export function uploadIO(deps: PushMutationDeps & { store: SyncPushStore; vaultId: string },
  limit: number, started: (file: FileHandle) => void, register: (id: string) => void,
): Pick<PushIO<FileHandle>, "open" | "size" | "stage" | "block" | "release"> {
  const { store, fileReader, syncCryptoContext } = deps;
  async function block({ mutation }: FileHandle, bytes: number | null) {
    await withSyncState(store, { entryIds: [mutation.entryId] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!current || !isCurrentMutation(current, mutation)) return;
      await store.updateDirtyEntry({
        ...current, status: "blocked", blockedReason: bytes === null ? "incompatible_path" : "file_too_large",
        blockedEncryptedSizeBytes: bytes, blockedMaxFileSizeBytes: bytes === null ? null : limit || null,
      });
    });
  }
  return {
    block,
    release(file) { file.verification?.dispose(); file.upload?.release(); },
    async open(file) {
      const { mutation } = file;
      register(mutation.mutationId);
      file.metadata = await syncCryptoContext.decryptMetadata(mutation.encryptedMetadata, metadataContextFromPendingMutation(mutation));
      started(file);
      const { path, hash } = file.metadata;
      if (deps.isDeviceFileExcluded?.(path) || await deps.isExcludedAlias?.(path)) return { kind: "deferred" };
      if (fileReader.isExcludedPath) {
        const excluded = fileReader.isExcludedPath.bind(fileReader);
        const disposition = await withSyncState(store, { entryIds: [mutation.entryId], paths: [path] }, async () => {
          if (!isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation)) return "retry" as const;
          const remote = await store.getRemoteStateById(mutation.entryId);
          for (const candidate of new Set([path, remote?.path])) {
            if (candidate && await excluded(candidate)) {
              await store.clearDirtyEntryByMutationId(mutation.mutationId);
              await store.clearLocalState(mutation.entryId);
              return "deferred" as const;
            }
          }
          return null;
        });
        if (disposition) return { kind: disposition };
      }
      return { kind: "inspect", ...mutationHeader(mutation), path: wasmPath(path), metadataHash: hash };
    },
    async size(file) {
      const { path } = metadata(file);
      const { entryId, hash } = file.mutation;
      const stat = await fileReader.statFile?.(path);
      file.plaintextBytes = stat?.size ?? (fileReader.getFileSize
        ? await fileReader.getFileSize(path) : (await store.getEntryById(entryId))?.localSize ?? null);
      if (!stat) return null;
      const oversized = checkStoredLimit(fileSizes(stat.size), limit);
      return oversized ? [{ path, hash, stat, local: await store.getLocalStateById(entryId) }, oversized.storedBytes] : null;
    },
    async stage(file, reuseBase, retainCiphertext, replace) {
      const { mutation } = file;
      const { entryId, blobId, hash, encryptedMetadata } = mutation;
      const { path } = metadata(file);
      if (!blobId || !hash) throw new Error("Missing upload identity");
      const upload = await reserveContentUpload(deps, {
        vaultId: deps.vaultId, blobId, encryptedMetadata, path, plaintextBytes: file.plaintextBytes ?? null,
        expectedHash: hash, maxStoredBytes: limit, reuseBase, retainCiphertext,
      });
      const watch = syncStateCoordinator(store).watch();
      try {
        const staged = await upload.stage();
        switch (staged.kind) {
          case "staged": file.upload = staged; return { kind: "ready" };
          case "quota":
          case "tooLarge": return staged;
          case "changed": return await withSyncState<{ kind: "retry" | "blocked" }>(store, { entryIds: [entryId], paths: [path] }, async () => {
            if (!isCurrentMutation(await store.getDirtyEntryMutation(entryId), mutation)) return { kind: "retry" };
            const existing = await store.getEntryById(entryId);
            const remote = await store.getRemoteStateById(entryId);
            const local = await store.getLocalStateById(entryId);
            const localPath = local?.path && local.path !== path && await fileReader.areSameFilePaths?.(local.path, path)
              ? local.path : path;
            const { storedBytes, plaintextBytes } = staged.sizes;
            const { base, blocked } = replace({ mutation: mutationHeader(mutation), remote, storedBytes, limit });
            const update = await buildLocalFileUpsert({
              metadataCrypto: syncCryptoContext, path, entryId, base, previousLocal: local ?? existing, hash: staged.hash,
            }, localPath, null);
            update.local.localSize = plaintextBytes;
            if (blocked) update.dirty = {
              ...update.dirty, status: "blocked", blockedReason: "file_too_large",
              blockedEncryptedSizeBytes: storedBytes, blockedMaxFileSizeBytes: limit,
            };
            await store.applyReconcileEntryUpdates([update]);
            return { kind: blocked ? "blocked" : "retry" };
          }, watch);
        }
      } catch (error) {
        if (error instanceof SyncStateChangedError) return { kind: "retry" };
        throw error;
      } finally {
        watch.dispose();
        if (!file.upload) upload.release();
      }
    },
  };
}
