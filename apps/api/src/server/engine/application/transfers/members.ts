import {
  matchesDeclaration,
  uploadObjectState,
  validDeclaration,
  type Declaration,
  type MemberStatus,
  type UploadQuery,
} from "../../domain/transfers/upload";
import type { StoredMember } from "../ports/v3-object-store";
import { attachObjectBatch, ownedPage } from "../blobs/v3-objects";
import { check } from "../errors";
import { requireActive, summary, type Context } from "./session";

function uploadMember(row: StoredMember): MemberStatus {
  if (
    row.kind === "whole" ||
    row.kind === "manifest" ||
    (row.state !== "live" && row.state !== "staged")
  ) {
    throw new Error("Invalid upload member");
  }
  return {
    blobId: row.blobId,
    kind: row.kind,
    sizeBytes: row.sizeBytes,
    intent: row.createdHere ? "new" : "reuse",
    ...(row.createdHere && row.pageMembers !== null ? { pageMembers: row.pageMembers } : {}),
    state: uploadObjectState(row),
  };
}

export function uploadStatus(ctx: Context, query: UploadQuery) {
  const current = requireActive(ctx, query.transferId);
  const { transferId, rootId } = current.upload;
  const { parentId = rootId, after } = query;
  if (parentId !== rootId) ownedPage(ctx.stores.objects, current.upload, parentId);
  const { objects } = ctx.stores;
  const last = objects.lastMember(parentId);
  const nextBatch = last ? last.batch + 1 : 0;
  if (after) {
    check(
      after.transferId === transferId &&
        after.parentId === parentId &&
        Number.isSafeInteger(after.batch) &&
        after.batch >= 0 &&
        after.batch < nextBatch,
      "invalid_cursor",
    );
  }
  const batch = after ? after.batch + 1 : 0;
  return {
    ...summary(current),
    parentId,
    nextBatch,
    children: batch < nextBatch ? objects.batch(parentId, batch).map(uploadMember) : [],
    after: batch + 1 < nextBatch ? { transferId, parentId, batch } : null,
  };
}

export function declareMembers(ctx: Context, input: Declaration) {
  const { stores, now, newId } = ctx;
  const { transferId, parentId, batch, children } = input;
  const current = requireActive(ctx, transferId);
  const { root, upload } = current;
  check(upload.memberKind !== null, "invalid_parent");
  const direct = parentId === upload.rootId;
  const page = direct ? null : ownedPage(stores.objects, upload, parentId);
  const total = page?.pageMembers ?? upload.expectedMembers;
  check(
    validDeclaration(input, direct ? upload.memberKind : "block", total),
    "invalid_declaration",
  );
  const last = stores.objects.lastMember(parentId);
  const replay = last !== null && batch <= last.batch;
  if (!replay) {
    check(upload.phase === "open", "upload_not_open");
    check(
      batch === (last ? last.batch + 1 : 0) && (!last || children[0].blobId > last.childId),
      "batch_out_of_order",
    );
    if (!direct) {
      check(upload.declaredMembers === upload.expectedMembers, "batch_out_of_order");
      // Each new page must finish declaration before the next one starts.
      // Its blocks can still be missing when shared with the next page.
      if (batch === 0) {
        const previous = stores.uploads.previousPage(upload.rootId, parentId);
        check(
          !previous || stores.objects.countChildren(previous.id) === previous.members,
          "batch_out_of_order",
        );
      }
    }
    if (ctx.budget) {
      const pending =
        direct && batch > 0 && upload.memberKind === "page"
          ? stores.objects.declaredPageMembers(parentId)
          : 0;
      const remaining = direct ? total - upload.declaredMembers - children.length : 0;
      ctx.budget.declare(ctx.author.vaultId, input, pending + remaining);
    }
    attachObjectBatch(ctx, input, now, newId, { upload, root, page });
    ctx.budget?.verify(ctx.author.vaultId);
  }
  const members = stores.objects.batch(parentId, batch).map(uploadMember);
  if (replay) check(matchesDeclaration(children, members), "declaration_conflict");
  return {
    replay,
    nextBatch: replay ? last.batch + 1 : batch + 1,
    missingIds: members.filter((child) => child.state === "missing").map((child) => child.blobId),
  };
}
