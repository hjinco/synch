import { isAutoMergeTextPath } from "@synch/sync-engine/rules";
import type { SyncEngineContract } from "@synch/sync-engine";
import { encodeBase64 } from "@synch/vault-crypto";
import { decodeUtf8 } from "../../content/content";
import type { ContentReservation } from "../../content/content-runtime";
import { decryptSyncBlob, encryptSyncBlob, encryptSyncMetadata } from "../../crypto/crypto";
import type { SyncEntryStateRow, TextMergeIntent } from "../../store/records";
import type { PullEntryStateApplierDeps, PullEntryStateStore } from "../contracts";
import { requireBlobId, type PlannedEntryState, type PreparedEntryBlob, type PreparedPendingMerge } from "../types";

export async function preparePendingTextMerge(
  engine: SyncEngineContract,
  deps: Pick<PullEntryStateApplierDeps, "vaultAdapter" | "contentRuntime" | "getRemoteVaultKey">,
  store: Pick<PullEntryStateStore, "getBlob">,
  plan: PlannedEntryState,
  entryState: SyncEntryStateRow | null,
  remoteBlob: PreparedEntryBlob | null,
  reservation?: ContentReservation,
): Promise<PreparedPendingMerge | null> {
  const dirty = entryState?.dirty ?? null;
  const local = entryState?.local ?? null;
  const base = entryState?.base ?? null;
  if (
    dirty?.op !== "upsert" ||
    entryState?.entryId !== plan.state.entryId ||
    plan.state.deleted ||
    !plan.finalPath ||
    !local?.path ||
    local.path !== plan.finalPath ||
    !isAutoMergeTextPath(plan.finalPath) ||
    !base?.blobId ||
    !base.hash ||
    !remoteBlob ||
    !plan.hash
  ) {
    return null;
  }

  const finalPath = plan.finalPath;
  const baseHash = plan.hash;
  const localPath = local.path;

  const cachedBase = await store.getBlob(base.blobId);
  if (!cachedBase || cachedBase.hash !== base.hash) {
    return null;
  }
  if (!(await deps.vaultAdapter.exists(local.path))) {
    return null;
  }

  reservation?.retain(cachedBase.encryptedBytes.byteLength * 8);
  const baseBytes = await decryptSyncBlob(
    deps.getRemoteVaultKey(),
    cachedBase.encryptedBytes,
    { blobId: base.blobId },
  );

  return await deps.contentRuntime.withReadBytes(
    await deps.vaultAdapter.getFileSize(localPath),
    async () => await deps.vaultAdapter.readBytes(localPath),
    async (localBytes) => {
      const baseText = decodeUtf8(baseBytes);
      const localText = decodeUtf8(localBytes);
      const remoteText = decodeUtf8(remoteBlob.bytes);
      if (baseText === null || localText === null || remoteText === null) {
        return null;
      }

      const merged = engine.mergeText(baseText, localText, remoteText);
      if (merged.status !== "clean") {
        return null;
      }

      let mergedBytes: Uint8Array = new TextEncoder().encode(merged.text);
      const hashed = await deps.contentRuntime.hashAndReturnBytes(mergedBytes);
      mergedBytes = hashed.bytes;
      const mergedHash = hashed.hash;
      const keepSource = deps.vaultAdapter.canCompareTextForWrite?.(localText, finalPath) === false;
      if (mergedHash === plan.hash && !keepSource) {
        return { kind: "remote-text", sourceText: localText };
      }

      const blobId = crypto.randomUUID();
      const sourceBlobId = crypto.randomUUID();
      const key = deps.getRemoteVaultKey();
      reservation?.retain((localBytes.byteLength + mergedBytes.byteLength) * 4);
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
          baseBlobId: requireBlobId(plan.state),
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
