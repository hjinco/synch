import { metadataContextFromPendingMutation } from "./mutation-metadata";
import { createSyncCryptoContext, decryptSyncMetadata, type SyncCryptoContext } from "../crypto/crypto";
import type { SyncVaultFile, SyncVaultPathAliases } from "../vault/ports";
import type { SyncMutationStore } from "../store/ports";
import type { LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow } from "../store/store";

type PendingMutationWriter = Pick<SyncMutationStore, "replaceDirtyEntry">;

/** Content edits retain the remote spelling of a path mapped onto a shared
 * local directory. An explicit pending rename already carries its own spelling. */
export async function pathForLocalEdit({
  path, localPath, remotePath, vault, getPending, getRemoteVaultKey,
}: {
  path: string;
  localPath: string | null | undefined;
  remotePath: string | null | undefined;
  vault: SyncVaultPathAliases;
  getPending: () => PendingMutationRow | null | Promise<PendingMutationRow | null>;
  getRemoteVaultKey: () => Uint8Array;
}): Promise<string> {
  if (path !== localPath || !remotePath || remotePath === path ||
      !await vault.areSameFilePaths?.(path, remotePath)) return path;
  const pending = await getPending();
  if (pending?.op !== "upsert") return remotePath;
  return (await decryptSyncMetadata(getRemoteVaultKey(), pending.encryptedMetadata,
    metadataContextFromPendingMutation(pending))).path;
}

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

export type LocalFileStat = Pick<SyncVaultFile, "mtime" | "size">;

/** Reuse the same row when neither the content nor its cached stat changed. */
export function localStateForMatchingHash(
  existing: LocalSyncEntryRow | null, hash: string, stat: LocalFileStat | null,
): LocalSyncEntryRow | null {
  if (!existing || existing.deleted || existing.hash !== hash) return null;
  if (!stat || (existing.localMtime === stat.mtime && existing.localSize === stat.size)) return existing;
  return { ...existing, localMtime: stat.mtime, localSize: stat.size };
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
    await store.replaceDirtyEntry(update.dirty, { requireBaseBlob: update.requireBaseBlob });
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

/** A local-only file can be discarded without queuing a remote deletion. */
export function planServerBackedDelete(base: RemoteSyncEntryRow | null, path: string) {
  if (!base || base.revision === 0) return null;

  const local: LocalSyncEntryRow = {
    entryId: base.entryId,
    path: null,
    blobId: null,
    hash: null,
    deleted: true,
    updatedAt: Date.now(),
    localMtime: null,
    localSize: null,
  };
  return { local, mutation: { entryId: base.entryId, base, path, hash: null } };
}

export async function queueLocalDeleteMutation(
  store: PendingMutationWriter,
  input: LocalDelete & { remoteVaultKey: Uint8Array },
): Promise<PendingMutationRow> {
  const metadataCrypto = createSyncCryptoContext(input.remoteVaultKey);
  try {
    const mutation = await buildLocalMutation({ ...input, metadataCrypto });
    await store.replaceDirtyEntry(mutation);
    return mutation;
  } finally {
    metadataCrypto.dispose();
  }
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
