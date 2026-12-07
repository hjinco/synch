import { encodeBase64 } from "@synch/vault-crypto";
import { decodeUtf8 } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { decryptSyncBlob, encryptSyncBlob, encryptSyncMetadata } from "../crypto/crypto";
import type { TextMergeIntent } from "../store/records";
import type { HashedBytes } from "../content/content";
import type { Base, Download, MergeBytes, Pending } from "../wasm/pull-ports";
import type { SyncPullServiceDeps, SyncPullStore } from "./pull-deps";

export type PreparedMerge =
  | { kind: "local"; sourceText: string; bytes: Uint8Array; intent: TextMergeIntent }
  | { kind: "remote-text"; sourceText: string }
  | { kind: "keep-source"; merged: HashedBytes; intent: TextMergeIntent };

export async function preparePendingTextMerge(
  deps: Pick<SyncPullServiceDeps, "vaultAdapter" | "contentRuntime" | "getRemoteVaultKey">,
  store: Pick<SyncPullStore, "getBlob">,
  plan: Download,
  dirty: Pending,
  base: Base,
  remoteBytes: Uint8Array,
  merge: MergeBytes,
  reservation: ContentReservation,
): Promise<PreparedMerge | null> {
  const { finalPath, hash: baseHash } = plan;
  if (!finalPath || !baseHash || !base.blobId || !base.hash) throw new Error("Incomplete pull merge plan");

  const cachedBase = await store.getBlob(base.blobId);
  if (!cachedBase || cachedBase.hash !== base.hash) {
    return null;
  }
  if (!(await deps.vaultAdapter.exists(finalPath))) {
    return null;
  }

  reservation.retain(cachedBase.encryptedBytes.byteLength * 8);
  const baseBytes = await decryptSyncBlob(
    deps.getRemoteVaultKey(),
    cachedBase.encryptedBytes,
    { blobId: base.blobId },
  );

  return await deps.contentRuntime.withReadBytes(
    await deps.vaultAdapter.getFileSize(finalPath),
    async () => await deps.vaultAdapter.readBytes(finalPath),
    async (localBytes) => {
      const merged = merge(baseBytes, localBytes, remoteBytes);
      if (merged === undefined) return null;
      const localText = decodeUtf8(localBytes);
      if (localText === null) throw new Error("Invalid UTF-8 in clean merge source");
      const hashed = await deps.contentRuntime.hashAndReturnBytes(merged);
      const { bytes: mergedBytes, hash: mergedHash } = hashed;
      const keepSource = deps.vaultAdapter.canCompareTextForWrite?.(localText, finalPath) === false;
      if (mergedHash === baseHash && !keepSource) {
        return { kind: "remote-text", sourceText: localText };
      }

      const blobId = crypto.randomUUID();
      const sourceBlobId = crypto.randomUUID();
      const key = deps.getRemoteVaultKey();
      reservation.retain((localBytes.byteLength + mergedBytes.byteLength) * 4);
      const staged = {
        sourceBlobId,
        sourceCiphertext: encodeBase64(await encryptSyncBlob(key, localBytes, { blobId: sourceBlobId })),
        mergedCiphertext: encodeBase64(await encryptSyncBlob(key, mergedBytes, { blobId })),
      };
      const intent: TextMergeIntent = {
        entryId: dirty.entryId,
        path: finalPath,
        keepSource,
        sourceMutationId: dirty.mutationId,
        staged,
        sourceHash: await deps.contentRuntime.hash(localBytes),
        remoteUpdatedAt: plan.state.updatedAt,
        mutation: {
          entryId: dirty.entryId,
          mutationId: crypto.randomUUID(),
          op: "upsert",
          baseRevision: plan.state.revision,
          baseBlobId: plan.state.blobId,
          baseHash,
          blobId,
          hash: mergedHash,
          createdAt: Date.now(),
          encryptedMetadata: await encryptSyncMetadata(
            deps.getRemoteVaultKey(),
            { path: finalPath, hash: mergedHash },
            { entryId: dirty.entryId, revision: plan.state.revision + 1, op: "upsert", blobId },
          ),
        },
      };
      return keepSource ? { kind: "keep-source", merged: hashed, intent } :
        { kind: "local", sourceText: localText, bytes: mergedBytes, intent };
    },
    reservation,
  );
}
