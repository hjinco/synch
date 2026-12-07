import type { LocalFileStat } from "../../entries";
import { createSyncCryptoContext, type SyncCryptoContext } from "../../crypto/crypto";
import type { SyncReconcileStore } from "../../store/ports";
import type { LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow } from "../../store/records";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";

type PendingMutationWriter = Pick<SyncReconcileStore, "applyReconcileEntryUpdates">;

type MutationContent = Pick<LocalSyncEntryRow, "deleted" | "blobId" | "hash">;
type MutationBase = MutationContent & Pick<RemoteSyncEntryRow, "revision">;
type MetadataWriter = Pick<SyncCryptoContext, "encryptMetadata">;

interface LocalUpsert {
  entryId: string;
  path: string;
  base: MutationBase | null | undefined;
  previousLocal?: MutationContent | null;
  hash: string;
  requireBaseBlob?: boolean;
}

interface LocalDelete {
  entryId: string;
  path: string;
  base: MutationBase;
  hash: null;
}

export async function buildLocalFileUpsert(
  input: LocalUpsert & { metadataCrypto: MetadataWriter },
  localPath: string,
  stat: LocalFileStat | null,
) {
  const dirty = await buildLocalMutation(input);
  const { entryId, blobId } = dirty;
  const local: LocalSyncEntryRow = {
    entryId, path: localPath, blobId, hash: input.hash, deleted: false, updatedAt: Date.now(),
    localMtime: stat?.mtime ?? null, localSize: stat?.size ?? null,
  };
  return { entryId, local, dirty, requireBaseBlob: input.requireBaseBlob };
}

export async function queueLocalFileUpsert(
  store: PendingMutationWriter,
  input: LocalUpsert & { remoteVaultKey: Uint8Array },
  localPath = input.path,
  stat: LocalFileStat | null = null,
) {
  const metadataCrypto = createSyncCryptoContext(input.remoteVaultKey);
  try {
    const update = await buildLocalFileUpsert({ ...input, metadataCrypto }, localPath, stat);
    await store.applyReconcileEntryUpdates([update]);
    return update;
  } finally {
    metadataCrypto.dispose();
  }
}

export async function buildLocalMutation(
  input: (LocalUpsert | LocalDelete) & { metadataCrypto: MetadataWriter },
): Promise<PendingMutationRow> {
  const { entryId, path, base, hash, metadataCrypto } = input;
  const op: PendingMutationRow["op"] = hash === null ? "delete" : "upsert";
  const identity = {
    entryId,
    baseRevision: base?.revision ?? 0,
    op,
    blobId: hash === null ? null : createNextBlobId(input.previousLocal ?? base, hash),
  };

  return {
    ...identity,
    mutationId: crypto.randomUUID(),
    baseBlobId: base?.blobId ?? null,
    baseHash: base?.hash ?? null,
    hash,
    encryptedMetadata: await metadataCrypto.encryptMetadata(
      { path, hash },
      metadataContextFromPendingMutation(identity),
    ),
    createdAt: Date.now(),
  };
}

export function withStat(local: LocalSyncEntryRow, stat: LocalFileStat): LocalSyncEntryRow {
  return { ...local, localMtime: stat.mtime, localSize: stat.size };
}

export async function buildLocalDelete(
  base: RemoteSyncEntryRow, path: string, now: number, metadataCrypto: MetadataWriter,
) {
  const { entryId } = base;
  const local: LocalSyncEntryRow = {
    entryId, path: null, blobId: null, hash: null, deleted: true, updatedAt: now, localMtime: null, localSize: null,
  };
  const dirty = await buildLocalMutation({ entryId, base, path, hash: null, metadataCrypto });
  return { entryId, local, dirty };
}

function createNextBlobId(
  entry: MutationContent | null | undefined,
  hash: string,
): string {
  if (entry && !entry.deleted && entry.hash === hash && entry.blobId) {
    return entry.blobId;
  }

  return crypto.randomUUID();
}
