import {
  MAX_BATCH_CHILDREN,
  validChild,
  validRoot,
  type ChildSpec,
  type ObjectSpec,
} from "../blobs/v3-objects";

export type UploadPlan = {
  transferId: string;
  entryId: string;
  mutationId: string;
  baseRevision: number;
  root: ObjectSpec;
  memberKind: "block" | "page" | null;
  expectedMembers: number;
  reuseRoot: boolean;
  checksum?: Uint8Array;
};

export type Declaration = {
  transferId: string;
  parentId: string;
  batch: number;
  children: readonly ChildSpec[];
};

/** Status pages follow the original immutable declaration batches. */
type UploadCursor = Pick<Declaration, "transferId" | "parentId" | "batch">;
export type UploadQuery = { transferId: string; parentId?: string; after?: UploadCursor };
export type MemberStatus = ChildSpec & { state: "missing" | "writing" | "live" };

export function uploadObjectState(row: {
  state: string;
  ioUntil: number | null;
}): MemberStatus["state"] {
  if (row.state === "live") return "live";
  return row.ioUntil === null ? "missing" : "writing";
}

export function validPlan(plan: UploadPlan) {
  const { root, memberKind, expectedMembers, baseRevision, checksum, reuseRoot } = plan;
  if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof reuseRoot !== "boolean")
    return false;
  if (!validRoot(root, memberKind, expectedMembers)) return false;
  if (checksum !== undefined && checksum.length !== 32) return false;
  if (root.kind === "manifest") return !reuseRoot;
  return reuseRoot || checksum !== undefined;
}

/** A fixed tuple prevents input property order or extra transport fields from
 * affecting replay. The authenticated identity is checked separately. */
export function canonicalUpload(plan: UploadPlan) {
  const { root } = plan;
  return JSON.stringify([
    plan.transferId,
    plan.entryId,
    plan.mutationId,
    plan.baseRevision,
    root.kind,
    root.blobId,
    root.sizeBytes,
    plan.memberKind,
    plan.expectedMembers,
    plan.reuseRoot,
    plan.checksum ? Array.from(plan.checksum) : null,
  ]);
}

export function validDeclaration(
  { parentId, batch, children }: Declaration,
  kind: "page" | "block",
  total: number,
) {
  if (
    !Number.isSafeInteger(batch) ||
    batch < 0 ||
    !children.length ||
    children.length !== Math.min(MAX_BATCH_CHILDREN, total - batch * MAX_BATCH_CHILDREN)
  )
    return false;
  return children.every(
    (child, i) =>
      child.blobId !== parentId &&
      (i === 0 || child.blobId > children[i - 1].blobId) &&
      (child.intent === "new" || child.intent === "reuse") &&
      validChild(child, kind),
  );
}

export function matchesDeclaration(
  children: readonly ChildSpec[],
  stored: readonly MemberStatus[],
) {
  return (
    children.length === stored.length &&
    children.every((child, i) => {
      const old = stored[i];
      return (
        child.blobId === old.blobId &&
        child.kind === old.kind &&
        child.sizeBytes === old.sizeBytes &&
        child.intent === old.intent &&
        child.pageMembers === old.pageMembers
      );
    })
  );
}
