import type { ContentReservation } from "../content/content-runtime";
import { downloadSizes } from "../content-storage/sizes";
import { downloadVerifiedContent } from "../content-storage/read";
import { createSyncCryptoContext } from "../crypto/crypto";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { Download } from "../wasm/pull-ports";
import type { SyncPullServiceDeps, SyncPullStore } from "./pull-deps";
import type { PreparedMerge } from "./pull-merge";

interface Blob {
  plan: Download;
  transfer: FileTransferLog;
  bytes: Uint8Array;
  journalCiphertext?: Uint8Array;
  merge?: PreparedMerge;
}

export class PullPayload {
  private readonly blobs = new Map<string, Blob>();
  readonly copies = new Map<string, Uint8Array>();

  constructor(readonly reservation: ContentReservation) {}

  blob(id: string): Blob {
    const blob = this.blobs.get(id);
    if (!blob) throw new Error("Missing prepared pull content");
    return blob;
  }

  async load(deps: SyncPullServiceDeps, store: SyncPullStore, vaultId: string, plan: Download, checkSelection: () => void) {
    const { reservation } = this;
    const { finalPath: path, state: { entryId, revision, blobId, blobSize } } = plan;
    if (plan.content === "adopt") return cacheAdopted(deps, store, plan, reservation);
    const size = blobSize == null ? null : downloadSizes(blobSize).plaintextBytesHint;
    const transfer = new FileTransferLog(deps.diagnostics, "download", path, size);
    const content = await downloadVerifiedContent(deps, {
      vaultId, blobId, expectedHash: plan.hash,
      hashError: `Entry state ${entryId}@${revision} hash does not match metadata.`,
      sizeHint: blobSize == null ? undefined : {
        storedBytes: blobSize, error: `Entry state ${entryId} blob size does not match metadata.`,
      },
      ciphertext: plan.cacheBase ? { mergeBaseFor: entryId } : deps.vaultAdapter.atomicWrites ? "discard" : "journal",
      transfer, reservation, checkSelection,
    });
    if (content.mergeBase) await store.putBlob({ ...content.mergeBase, cachedAt: Date.now() });
    this.blobs.set(entryId, { plan, transfer, bytes: content.bytes, journalCiphertext: content.journalCiphertext });
  }
}

export async function diskHash(deps: SyncPullServiceDeps, path: string, reservation: ContentReservation) {
  const vault = deps.vaultAdapter;
  if (!await vault.exists(path)) return null;
  return deps.contentRuntime.hashFile(path, await vault.getFileSize(path), () => vault.readBytes(path), reservation);
}

async function cacheAdopted(deps: SyncPullServiceDeps, store: SyncPullStore, plan: Download, reservation: ContentReservation) {
  const { finalPath: path, hash: expectedHash } = plan;
  if (!(await deps.vaultAdapter.exists(path))) {
    throw new PullLocalSnapshotChangedError(path);
  }

  const size = await deps.vaultAdapter.getFileSize(path);
  if (!plan.cacheBase) {
    const hash = await deps.contentRuntime.hashFile(path, size, () => deps.vaultAdapter.readBytes(path), reservation);
    if (hash !== expectedHash) throw new PullLocalSnapshotChangedError(path);
    return;
  }
  const hashed = await deps.contentRuntime.readAndHash(
    size,
    async () => await deps.vaultAdapter.readBytes(path),
    reservation,
  );
  if (hashed.hash !== expectedHash) {
    throw new PullLocalSnapshotChangedError(path);
  }

  const blobId = plan.state.blobId;
  const syncCrypto = createSyncCryptoContext(deps.getRemoteVaultKey());
  try {
    await store.putBlob({
      blobId,
      hash: expectedHash,
      encryptedBytes: await syncCrypto.encryptBlob(hashed.bytes, { blobId }),
      role: "remote",
      refEntryId: plan.state.entryId,
      cachedAt: Date.now(),
    });
  } finally {
    syncCrypto.dispose();
  }
}

export class PullLocalSnapshotChangedError extends Error {
  readonly code = "local_snapshot_changed" as const;

  constructor(readonly path: string) {
    super(`Local file changed while adopting remote entry: ${path}`);
    this.name = "PullLocalSnapshotChangedError";
  }
}
