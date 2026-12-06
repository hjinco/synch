import type { SyncedEntryMetadata } from "@synch/sync-engine";
import { decryptSyncMetadata } from "../../crypto/crypto";
import type { RemoteEntryState } from "../../remote/changes";
import type { PullEntryStateApplierDeps } from "../contracts";
import { DEFAULT_PREPARE_CONCURRENCY, requireBlobId, type PullEntryStateManifestItem } from "../types";

export async function createManifestItems(
  deps: Pick<PullEntryStateApplierDeps, "getRemoteVaultKey" | "prepareConcurrency">,
  states: RemoteEntryState[],
): Promise<PullEntryStateManifestItem[]> {
  const remoteVaultKey = deps.getRemoteVaultKey();

  const concurrency = deps.prepareConcurrency ?? DEFAULT_PREPARE_CONCURRENCY;
  const limit = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
  const items = new Array<PullEntryStateManifestItem>(states.length);
  let next = 0;
  let failure: { index: number; error: unknown } | undefined;

  // Drain every worker before releasing the key. Report the first error in manifest order.
  const decode = async (index: number) => {
    const state = states[index];
    try {
      const metadata = await decryptSyncMetadata(remoteVaultKey, state.encryptedMetadata, {
        entryId: state.entryId,
        revision: state.revision,
        op: state.deleted ? "delete" : "upsert",
        blobId: state.blobId,
      });
      items[index] = { state, metadata };
    } catch (error) {
      if (!failure || index < failure.index) failure = { index, error };
    }
  };
  const worker = async () => {
    while (next < states.length) await decode(next++);
  };
  await Promise.all(Array.from({ length: Math.min(limit, states.length) }, worker));
  if (failure) throw failure.error;
  return items;
}

export type ValidatedManifestItem = PullEntryStateManifestItem & (
  | { kind: "live"; metadata: SyncedEntryMetadata & { hash: string } }
  | { kind: "deleted"; metadata: SyncedEntryMetadata & { hash: null } }
);

export function validateManifestItem(item: PullEntryStateManifestItem): ValidatedManifestItem {
  const { state, metadata } = item;
  if (!state.deleted) {
    requireBlobId(state);
    if (!metadata.hash) {
      throw new Error(`Entry state ${state.entryId}@${state.revision} is missing a hash.`);
    }
    return { ...item, kind: "live", metadata: { ...metadata, hash: metadata.hash } };
  }

  if (metadata.hash !== null) {
    throw new Error(`Deleted entry state ${state.entryId}@${state.revision} has a hash.`);
  }
  return { ...item, kind: "deleted", metadata: { ...metadata, hash: null } };
}
