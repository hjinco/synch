import { metadataContextFromPendingMutation } from "./mutation-metadata";
import { createSyncCryptoContext, decryptSyncMetadata, type SyncCryptoContext } from "./crypto";
import type { SyncVaultFile, SyncVaultPathAliases } from "../vault/ports";
import type { SyncMutationStore } from "../store/ports";
import type { LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow } from "../store/store";

export type PendingMutationWriter = Pick<SyncMutationStore, "replaceDirtyEntry">;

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

export interface QueueLocalUpsertMutationInput {
  remoteVaultKey: Uint8Array;
  path: string;
  entryId: string;
  base: MutationBase | null | undefined;
  previousLocal?: MutationLocalContent | null | undefined;
  hash: string;
  requireBaseBlob?: boolean;
}

export interface MutationBase {
  revision: number;
  deleted: boolean;
  blobId: string | null;
  hash: string | null;
}

export interface MutationLocalContent {
  deleted: boolean;
  blobId: string | null;
  hash: string | null;
}

export interface QueuedLocalUpsertMutation {
  entryId: string;
  blobId: string;
  mutation: PendingMutationRow;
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
  input: BuildLocalUpsertMutationInput, localPath: string, stat: LocalFileStat | null,
) {
  const { entryId, blobId, mutation } = await buildLocalUpsertMutation(input);
  const local: LocalSyncEntryRow = {
    entryId, path: localPath, blobId, hash: input.hash, deleted: false, updatedAt: Date.now(),
    localMtime: stat?.mtime ?? null, localSize: stat?.size ?? null,
  };
  return { entryId, local, dirty: mutation, requireBaseBlob: input.requireBaseBlob };
}

export async function queueLocalFileUpsert(
  store: PendingMutationWriter,
  input: QueueLocalUpsertMutationInput,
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

export interface BuildLocalUpsertMutationInput
  extends Omit<QueueLocalUpsertMutationInput, "remoteVaultKey"> {
  metadataCrypto: Pick<SyncCryptoContext, "encryptMetadata">;
}

export async function buildLocalUpsertMutation({
  metadataCrypto,
  ...input
}: BuildLocalUpsertMutationInput): Promise<QueuedLocalUpsertMutation> {
  const entryId = input.entryId;
  const baseRevision = input.base?.revision ?? 0;
  const blobId = createNextBlobId(input.previousLocal ?? input.base, input.hash);
  const identity = { entryId, baseRevision, op: "upsert" as const, blobId };
  const mutation: PendingMutationRow = {
    ...identity,
    mutationId: crypto.randomUUID(),
    baseBlobId: input.base?.blobId ?? null,
    baseHash: input.base?.hash ?? null,
    hash: input.hash,
    encryptedMetadata: await metadataCrypto.encryptMetadata(
      {
        path: input.path,
        hash: input.hash,
      },
      metadataContextFromPendingMutation(identity),
    ),
    createdAt: Date.now(),
  };

  return {
    entryId,
    blobId,
    mutation,
  };
}

export interface QueueLocalDeleteMutationInput {
  remoteVaultKey: Uint8Array;
  entryId: string;
  base: MutationBase;
  path: string;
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
  return { local, mutation: { entryId: base.entryId, base, path } };
}

export async function queueLocalDeleteMutation(
  store: PendingMutationWriter,
  input: QueueLocalDeleteMutationInput,
): Promise<PendingMutationRow> {
  const metadataCrypto = createSyncCryptoContext(input.remoteVaultKey);
  try {
    const mutation = await buildLocalDeleteMutation({
      ...input,
      metadataCrypto,
    });
    await store.replaceDirtyEntry(mutation);
    return mutation;
  } finally {
    metadataCrypto.dispose();
  }
}

export interface BuildLocalDeleteMutationInput
  extends Omit<QueueLocalDeleteMutationInput, "remoteVaultKey"> {
  metadataCrypto: Pick<SyncCryptoContext, "encryptMetadata">;
}

export async function buildLocalDeleteMutation({
  metadataCrypto,
  ...input
}: BuildLocalDeleteMutationInput): Promise<PendingMutationRow> {
  const identity = {
    entryId: input.entryId,
    baseRevision: input.base.revision,
    op: "delete" as const,
    blobId: null,
  };
  return {
    ...identity,
    mutationId: crypto.randomUUID(),
    baseBlobId: input.base.blobId,
    baseHash: input.base.hash,
    hash: null,
    encryptedMetadata: await metadataCrypto.encryptMetadata(
      {
        path: input.path,
        hash: null,
      },
      metadataContextFromPendingMutation(identity),
    ),
    createdAt: Date.now(),
  };
}

export function createNextBlobId(
  entry:
    | {
        deleted: boolean;
        blobId: string | null;
        hash: string | null;
      }
    | null
    | undefined,
  hash: string,
): string {
  if (entry && !entry.deleted && entry.hash === hash && entry.blobId) {
    return entry.blobId;
  }

  return crypto.randomUUID();
}
