import { hashBytes } from "../../content/content";
import type { SyncMetadataCryptoContext } from "../../test-support/crypto";
import { decryptSyncMetadata, encryptSyncMetadata } from "../../test-support/crypto";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncStore } from "../../store/ports";
import type { MarkEntryDirtyOptions, PendingMutationRow, SyncEntryRow } from "../../store/records";
import { markEntryDirty } from "../entries";

export const TEST_VAULT_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

export function syncedEntry(
  entry: Pick<SyncEntryRow, "entryId" | "path" | "blobId" | "hash"> & Partial<SyncEntryRow>,
): SyncEntryRow {
  return { revision: 1, deleted: false, updatedAt: 1, localMtime: null, localSize: null, ...entry };
}

type TestMutation = Pick<PendingMutationRow, "mutationId" | "entryId" | "blobId" | "hash"> &
  Partial<Omit<PendingMutationRow, "encryptedMetadata">> & { path: string };

export async function queueMutation(
  store: SyncStore,
  { path, op = "upsert", baseRevision = 0, createdAt = 1, ...entry }: TestMutation,
  options?: MarkEntryDirtyOptions,
): Promise<void> {
  const encryptedMetadata = await encryptTestMetadata({
    path,
    hash: entry.hash,
    entryId: entry.entryId,
    op,
    revision: baseRevision + 1,
    blobId: entry.blobId,
  });
  await markEntryDirty(store, { ...entry, op, baseRevision, createdAt, encryptedMetadata }, options);
}

export function createToken(): SyncTokenResponse {
  return { token: "sync-token", expiresAt: 1_000, vaultId: "vault-1", localVaultId: "local-vault-1" };
}

export function decryptPendingMetadata(pending: PendingMutationRow | null | undefined) {
  if (!pending) throw new Error("missing pending mutation");
  const { entryId, op, blobId, baseRevision, encryptedMetadata } = pending;
  return decryptSyncMetadata(TEST_VAULT_KEY, encryptedMetadata, {
    entryId,
    op,
    blobId,
    revision: baseRevision + 1,
  });
}

export function encryptTestMetadata({
  path,
  hash,
  ...context
}: SyncMetadataCryptoContext & { path: string; hash?: string | null }) {
  if (context.op === "delete") return encryptSyncMetadata(TEST_VAULT_KEY, { path, hash: null }, context);
  if (!hash) throw new Error("test metadata hash is required for upserts");
  return encryptSyncMetadata(TEST_VAULT_KEY, { path, hash }, context);
}

export async function putTestBaseBlob(
  store: SyncStore,
  input: { blobId: string; hash: string; bytes?: Uint8Array },
): Promise<void> {
  await store.putBlob({
    blobId: input.blobId,
    hash: input.hash,
    encryptedBytes: input.bytes ?? new Uint8Array(),
    role: "base",
    cachedAt: 1,
  });
}

/** Common identities for fixtures named "note", "a", etc. */
export function testFile(name: string, path = `Folder/${name}.md`) {
  return { entryId: `entry-${name}`, blobId: `blob-${name}`, path };
}
export async function queueNewFile(store: SyncStore, name: string, bytes: Uint8Array, createdAt = 1) {
  const file = testFile(name);
  const hash = await hashBytes(bytes);
  await store.upsertEntry(syncedEntry({ ...file, hash, revision: 0, localSize: bytes.byteLength }));
  await queueMutation(store, { ...file, hash, mutationId: `mutation-${name}`, createdAt });
  return hash;
}
