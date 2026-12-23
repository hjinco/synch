import type { ObjectSpec, StoredObject } from "../../domain/blobs/v3-objects";
import { uploadObjectState } from "../../domain/transfers/upload";
import { sameBytes } from "../digest";
import { ownedPage, requireWriteReady } from "../blobs/v3-objects";
import { check } from "../errors";
import { requireActive, summary, type Context } from "./session";

export type UploadObject = ObjectSpec & {
  transferId: string;
  pageId?: string;
  checksum: Uint8Array;
};

type WriteIdentity = { generation: string; rootGeneration: string };

function resolvePath(ctx: Context, input: UploadObject, expected?: WriteIdentity) {
  const { blobId, pageId, transferId } = input;
  const current = requireActive(ctx, transferId);
  const { root, upload } = current;
  const { objects } = ctx.stores;
  let row: StoredObject | null;
  if (blobId === root.blobId) {
    row = root;
    check(pageId === undefined, "invalid_object_path");
  } else if (pageId !== undefined) {
    ownedPage(objects, upload, pageId);
    check(input.kind === "block" && objects.hasMember(pageId, blobId), "invalid_object_path");
    row = objects.read(blobId);
  } else if (upload.memberKind === "page") {
    check(input.kind === "page", "invalid_object_path");
    row = ownedPage(objects, upload, blobId);
  } else {
    check(
      upload.memberKind === "block" &&
        input.kind === "block" &&
        objects.hasMember(root.blobId, blobId),
      "invalid_object_path",
    );
    row = objects.read(blobId);
  }
  check(
    row &&
      row.ownerEntryId === upload.entryId &&
      row.kind === input.kind &&
      row.sizeBytes === input.sizeBytes &&
      input.checksum.length === 32,
    "invalid_object",
  );
  check(!row.cipherSha256 || sameBytes(row.cipherSha256, input.checksum), "checksum_mismatch");
  if (row.state !== "live") {
    check(
      upload.phase === "open" &&
        row.state === "staged" &&
        root.state === "staged" &&
        row.stagedRootGeneration === root.storageGeneration,
      "object_not_staged",
    );
  }
  if (expected) {
    check(
      row.storageGeneration === expected.generation &&
        root.storageGeneration === expected.rootGeneration,
      "invalid_object",
    );
  }
  return { row, current };
}

/** Internal storage metadata only. Inspection never grants a durable write
 * lock. The storage dispatcher must pin I/O in the same transaction. */
export function inspectObject(ctx: Context, input: UploadObject, expected?: WriteIdentity) {
  const { row, current } = resolvePath(ctx, input, expected);
  const { root, upload } = current;
  if (row.state === "staged") requireWriteReady(ctx.stores.objects, upload, row);
  return {
    hasChecksum: row.cipherSha256 !== null,
    identity: { generation: row.storageGeneration, rootGeneration: root.storageGeneration },
    existing:
      row.state === "live" || row.ioUntil !== null
        ? { ...summary(current), changed: false, objectState: uploadObjectState(row) }
        : null,
  };
}

export function writeStatus(
  ctx: Context,
  input: UploadObject,
  identity: WriteIdentity,
  changed: boolean,
) {
  const { row, current } = resolvePath(ctx, input, identity);
  return { ...summary(current), changed, objectState: uploadObjectState(row) };
}
