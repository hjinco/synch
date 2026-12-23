import { canonicalId } from "../../domain/identity";
import type { MemberQuery, ObjectQuery } from "../../domain/transfers/download";
import { check } from "../errors";
import { directRead, leasedManifest, type Context, type ReadTarget } from "./leases";

// A reused page is a legitimate edge even when a different manifest created
// it. Never walk from a shared page back up to a parent.
function child(ctx: Context, entryId: string, parentId: string, childId: string) {
  check(
    canonicalId(childId) && ctx.stores.objects.hasMember(parentId, childId),
    "invalid_object_path",
  );
  const row = ctx.stores.blobs.readBlob(childId);
  check(
    row &&
      row.ownerEntryId === entryId &&
      row.ioUntil === null &&
      row.state === "live" &&
      (row.kind === "page" || row.kind === "block"),
    "invalid_object_path",
  );
  return row;
}

function requirePage(ctx: Context, { lease }: ReadTarget, pageId: string) {
  check(child(ctx, lease.entryId, lease.rootId, pageId).kind === "page", "invalid_object_path");
}

export function resolveRead(ctx: Context, input: ObjectQuery, newId: () => string): ReadTarget {
  const { rootId, objectId, pageId } = input;
  if (input.readId === undefined) {
    check(rootId === objectId && pageId === undefined, "invalid_object_path");
    return directRead(ctx, input, newId());
  }
  check(input.entryId === undefined && input.revision === undefined, "invalid_read");
  const manifest = leasedManifest(ctx, input);
  if (objectId === rootId) {
    check(pageId === undefined, "invalid_object_path");
    return manifest;
  }
  if (pageId !== undefined) requirePage(ctx, manifest, pageId);
  const { lease } = manifest;
  const row = child(ctx, lease.entryId, pageId ?? rootId, objectId);
  check(pageId === undefined || row.kind === "block", "invalid_object_path");
  return { row, lease };
}

export function listMembers(ctx: Context, input: MemberQuery) {
  const manifest = leasedManifest(ctx, input);
  const { rootId, parentId = rootId, after } = input;
  if (parentId !== rootId) requirePage(ctx, manifest, parentId);
  const { objects } = ctx.stores;
  const last = objects.lastMember(parentId);
  check(last, "invalid_object_path");
  if (after !== undefined) {
    check(
      after &&
        after.rootId === rootId &&
        after.parentId === parentId &&
        Number.isSafeInteger(after.batch) &&
        after.batch >= 0 &&
        after.batch < last.batch,
      "invalid_cursor",
    );
  }
  const batch = after ? after.batch + 1 : 0;
  const children = objects.batch(parentId, batch).map((row) => {
    const { blobId, kind, sizeBytes } = row;
    check(
      row.state === "live" &&
        row.ioUntil === null &&
        row.ownerEntryId === manifest.lease.entryId &&
        (kind === "block" || (parentId === rootId && kind === "page")),
      "invalid_object_path",
    );
    return { blobId, kind, sizeBytes };
  });
  check(children.length > 0, "invalid_object_path");
  return { parentId, children, after: batch < last.batch ? { rootId, parentId, batch } : null };
}
