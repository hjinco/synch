import type { MutationOrigin } from "../../domain/replication/history-policy";
import type { CurrentEntry } from "../../domain/replication/revision";
import type { EntryAuthor } from "../../domain/replication/types";
import { sameBytes } from "../digest";
import type { PublicationCheck } from "../transfers/publications";
import { usableRoot } from "../../domain/blobs/model";
import type { V3Mutation, V3Rejected } from "../../domain/replication/v3-mutation";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { Upload } from "../ports/upload-store";

type Stores = Pick<CoordinatorStores, "uploads" | "versions"> & {
  blobs: Pick<CoordinatorStores["blobs"], "readBlob">;
};

type Publication = {
  status: "ready";
  origin: MutationOrigin;
  upload: Upload | null;
  restoreSourceRevision: number | null;
};

export function reject(
  mutation: V3Mutation,
  code: V3Rejected["code"],
  message: string,
): V3Rejected {
  return {
    status: "rejected",
    mutationId: mutation.mutationId,
    entryId: mutation.entryId,
    code,
    message,
  };
}

/** A sealed transfer proves completion of the entire tree. Publication
 * touches only the transfer, its root and the entry's previous root. */
function authorizeUpload(
  stores: Stores,
  author: EntryAuthor,
  mutation: V3Mutation,
  now: number,
  transfer?: PublicationCheck,
): Publication | V3Rejected {
  const { entryId, mutationId, baseRevision, contentRef, transferId } = mutation;
  const upload = transferId ? stores.uploads.read(transferId) : null;
  if (
    !upload ||
    !contentRef ||
    upload.userId !== author.userId ||
    upload.localVaultId !== author.localVaultId ||
    upload.entryId !== entryId ||
    upload.mutationId !== mutationId ||
    upload.baseRevision !== baseRevision ||
    upload.rootId !== contentRef.rootId ||
    contentRef.rootKind !== (upload.memberKind ? "manifest" : "block")
  ) {
    return reject(mutation, "invalid_upload", "upload does not match this mutation");
  }
  if (upload.expiresAt <= now) return reject(mutation, "upload_expired", "upload expired");
  // A slow request may have yielded to cancellation and reuse of the IDs.
  if (
    transfer &&
    (!transfer.current() ||
      (transfer.uploadHash && !sameBytes(transfer.uploadHash, upload.requestHash)))
  ) {
    return reject(mutation, "invalid_upload", "upload plan changed before publication");
  }
  if (
    upload.phase !== "sealed" ||
    upload.missingCount !== 0 ||
    upload.declaredMembers !== upload.expectedMembers
  ) {
    return reject(mutation, "upload_not_sealed", "upload is not sealed");
  }
  return { status: "ready", origin: "edit", upload, restoreSourceRevision: null };
}

function authorizeMetadata(
  stores: Stores,
  author: EntryAuthor,
  mutation: V3Mutation,
  current: CurrentEntry | null,
  now: number,
): Publication | V3Rejected {
  const { entryId, mutationId, versionId, contentRef, op } = mutation;
  const writer = stores.uploads.writerForMutation(author.localVaultId, mutationId);
  if (writer && writer.expiresAt > now)
    return reject(mutation, "mutation_conflict", "mutation reserved by an upload");
  if (!current) return reject(mutation, "not_found", "entry not found");
  if (versionId) {
    const version = stores.versions.readRestoreSource(entryId, versionId);
    if (!version || version.expiresAt <= now)
      return reject(mutation, "not_found", "version not found");
    if (version.op !== op || version.blobId !== (contentRef?.rootId ?? null)) {
      return reject(mutation, "version_mismatch", "restore does not match the requested version");
    }
    return {
      status: "ready",
      origin: "restore",
      upload: null,
      restoreSourceRevision: version.sourceRevision,
    };
  }
  if (current.deleted || (op === "upsert" && current.blobId !== contentRef?.rootId)) {
    return reject(mutation, "invalid_reference", "expected the current live entry");
  }
  return { status: "ready", origin: "edit", upload: null, restoreSourceRevision: null };
}

export function authorizePublication(
  stores: Stores,
  author: EntryAuthor,
  mutation: V3Mutation,
  current: CurrentEntry | null,
  now: number,
  transfer?: PublicationCheck,
): (Publication & { promoteWhole: boolean }) | V3Rejected {
  const proof = mutation.transferId
    ? authorizeUpload(stores, author, mutation, now, transfer)
    : authorizeMetadata(stores, author, mutation, current, now);
  if (proof.status === "rejected") return proof;
  // Never turn an invalid legacy reference into restorable history or
  // reclassify staged/deleting ciphertext when releasing the old root.
  const { contentRef: ref, entryId } = mutation;
  const previous = current?.blobId ? stores.blobs.readBlob(current.blobId) : null;
  if (current && (current.deleted ? current.blobId !== null : !usableRoot(previous, entryId))) {
    return reject(mutation, "invalid_reference", "previous root is unavailable");
  }
  const next =
    ref && (previous?.blobId === ref.rootId ? previous : stores.blobs.readBlob(ref.rootId));
  if (ref && (next?.kind !== ref.rootKind || !usableRoot(next, entryId))) {
    return reject(
      mutation,
      "invalid_reference",
      "root is unavailable or does not match the reference",
    );
  }
  return {
    ...proof,
    origin: proof.upload && previous?.kind === "whole" ? "conversion" : proof.origin,
    promoteWhole: next?.kind === "whole" && (next.state !== "live" || next.deleteAfter !== null),
  };
}
