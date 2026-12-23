import type { BlobState, V3Kind } from "./model";

export const MAX_BATCH_CHILDREN = 256;
export const V3_UPLOAD_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_INLINE_BLOCKS = 256;
const MAX_PAGES = 1024;
const MAX_BLOCKS_PER_PAGE = 1024;
export const BLOCK_OVERHEAD = 32;

const batchLimits = { maxItems: 256, maxItemCipherBytes: 128 * 1024 } as const;
export const BLOCK_PUT_BATCH = { version: 2, ...batchLimits } as const;
export const BLOCK_GET_BATCH = { version: 1, ...batchLimits } as const;

export const V3_OBJECT_LIMITS = {
  maxBlockCipherBytes: 8 * 1024 * 1024 + BLOCK_OVERHEAD,
  maxManifestCipherBytes: 128 * 1024,
  maxPageCipherBytes: 128 * 1024,
  maxInlineBlocks: MAX_INLINE_BLOCKS,
  maxPages: MAX_PAGES,
  maxBlocksPerPage: MAX_BLOCKS_PER_PAGE,
  maxBatchChildren: MAX_BATCH_CHILDREN,
} as const;

export type ObjectSpec = {
  blobId: string;
  kind: V3Kind;
  sizeBytes: number;
};

export type ChildSpec = ObjectSpec & { intent: "new" | "reuse"; pageMembers?: number };

export type Allocation = ObjectSpec & {
  ownerEntryId: string;
  storageGeneration: string;
  pageMembers: number | null;
};

export type StoredObject = Allocation & {
  state: BlobState;
  stagedRootGeneration: string | null;
  deleteAfter: number | null;
  ioUntil: number | null;
  cipherSha256: Uint8Array | null;
};

function validSize({ kind, sizeBytes }: ObjectSpec, location: "root" | "child") {
  if (!Number.isSafeInteger(sizeBytes)) return false;
  if (kind !== "block") {
    const limit =
      kind === "page"
        ? V3_OBJECT_LIMITS.maxPageCipherBytes
        : V3_OBJECT_LIMITS.maxManifestCipherBytes;
    return sizeBytes > 28 && sizeBytes <= limit;
  }
  // An authenticated empty block is a complete file, never a member.
  const min = location === "root" ? BLOCK_OVERHEAD : BLOCK_OVERHEAD + 1;
  return sizeBytes >= min && sizeBytes <= V3_OBJECT_LIMITS.maxBlockCipherBytes;
}

export function validRoot(
  spec: ObjectSpec,
  memberKind: "block" | "page" | null,
  expectedMembers: number,
) {
  if (!validSize(spec, "root")) return false;
  if (memberKind === null) return spec.kind === "block" && expectedMembers === 0;
  const limit = memberKind === "page" ? MAX_PAGES : MAX_INLINE_BLOCKS;
  // The server sees distinct edges. Repeated occurrences share one edge.
  return (
    spec.kind === "manifest" &&
    Number.isInteger(expectedMembers) &&
    expectedMembers >= 1 &&
    expectedMembers <= limit
  );
}

export function validChild(child: ChildSpec, memberKind: "block" | "page") {
  if (child.kind !== memberKind || !validSize(child, "child")) return false;
  if (child.kind !== "page" || child.intent !== "new") return child.pageMembers === undefined;
  const count = child.pageMembers;
  return (
    count !== undefined && Number.isInteger(count) && count >= 1 && count <= MAX_BLOCKS_PER_PAGE
  );
}

type ReuseDecision =
  | { kind: "reuse" | "revive"; generation: string }
  | { kind: "reject"; code: "object_reuse_mismatch" | "object_not_confirmed" | "object_retired" };

export function decideReuse(
  row: StoredObject | null,
  spec: ObjectSpec,
  entryId: string,
  now: number,
  pageRootGeneration?: string,
): ReuseDecision {
  if (
    !row ||
    row.blobId !== spec.blobId ||
    row.ownerEntryId !== entryId ||
    row.kind !== spec.kind ||
    row.sizeBytes !== spec.sizeBytes ||
    row.kind === "manifest"
  ) {
    return { kind: "reject", code: "object_reuse_mismatch" };
  }
  const generation = row.storageGeneration;
  switch (row.state) {
    case "live":
      return { kind: "reuse", generation };
    case "staged":
      // Only sibling pages of this upload can share an unconfirmed block.
      return row.kind === "block" && row.stagedRootGeneration === pageRootGeneration
        ? { kind: "reuse", generation }
        : { kind: "reject", code: "object_not_confirmed" };
    case "pending_delete":
      if (row.deleteAfter !== null && row.deleteAfter > now) return { kind: "revive", generation };
      return { kind: "reject", code: "object_retired" };
    case "deleting":
      return { kind: "reject", code: "object_retired" };
  }
}
