import { sameBytes } from "../digest";
import { checkStorageQuota } from "../../domain/blobs/quota";
import {
  decideReuse,
  MAX_BATCH_CHILDREN,
  V3_UPLOAD_IDLE_MS,
  validChild,
  validRoot,
  type Allocation,
  type ChildSpec,
  type ObjectSpec,
  type StoredObject,
} from "../../domain/blobs/v3-objects";
import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { StorageStatusSnapshot } from "../../domain/vault-health/state";
import type { NewUpload, Upload } from "../ports/upload-store";
import type { ObjectEdge, V3ObjectStore } from "../ports/v3-object-store";

type Stores = Pick<CoordinatorStores, "objects" | "uploads" | "state" | "maintenance">;

function requireObject(condition: unknown, code = "invalid_object"): asserts condition {
  if (!condition) throw new SyncCoordinatorApplicationError(code);
}

type Reservation = { stores: Stores; quota: StorageStatusSnapshot };

// The session check read usage in this transaction. Charge once per reservation.
function charge({ stores, quota }: Reservation, sizeBytes: number) {
  if (!sizeBytes) return;
  const rejected = checkStorageQuota(quota, sizeBytes);
  if (rejected) throw new SyncCoordinatorApplicationError(rejected.code, rejected);
  requireObject(Number.isSafeInteger(quota.storageUsedBytes + sizeBytes));
  stores.state.adjustStorageUsedBytes(sizeBytes);
}

function requireReuse(
  row: StoredObject | null,
  spec: ObjectSpec,
  entryId: string,
  now: number,
  pageRootGeneration?: string,
) {
  const decision = decideReuse(row, spec, entryId, now, pageRootGeneration);
  if (decision.kind === "reject") throw new SyncCoordinatorApplicationError(decision.code);
  return decision;
}

function allocation(
  spec: ObjectSpec & { pageMembers?: number },
  entryId: string,
  generation: string,
) {
  return {
    blobId: spec.blobId,
    kind: spec.kind,
    sizeBytes: spec.sizeBytes,
    ownerEntryId: entryId,
    storageGeneration: generation,
    pageMembers: spec.pageMembers ?? null,
  };
}

/** These operations run inside the caller's synchronous unit of work. The
 * transfer layer authenticates and handles replay before making any changes.
 * Insert the initial pin and counters together with the root reservation. */
export function reserveObjectRoot(
  ctx: Reservation,
  upload: NewUpload,
  spec: ObjectSpec,
  intent: "new" | "reuse",
  now: number,
  newId: () => string,
  checksum?: Uint8Array,
) {
  const { stores } = ctx;
  const { objects } = stores;
  requireObject(upload.expiresAt > now && upload.rootId === spec.blobId, "upload_not_open");
  requireObject(validRoot(spec, upload.memberKind, upload.expectedMembers));
  const pin =
    intent === "reuse"
      ? ({ phase: "sealed", missingCount: 0 } as const)
      : ({ phase: "open", missingCount: 1 } as const);
  requireObject(stores.uploads.insert({ ...upload, ...pin }), "upload_conflict");
  let generation: string;
  if (intent === "reuse") {
    const row = objects.read(spec.blobId);
    const decision = requireReuse(row, spec, upload.entryId, now);
    if (checksum)
      requireObject(
        row?.cipherSha256 && sameBytes(row.cipherSha256, checksum),
        "checksum_mismatch",
      );
    if (decision.kind === "revive") objects.revive([spec.blobId]);
    generation = decision.generation;
    requireObject(objects.countChildren(spec.blobId) === 0);
  } else {
    generation = newId();
    charge(ctx, spec.sizeBytes);
    requireObject(
      objects.insert(allocation(spec, upload.entryId, generation), generation, now, checksum),
      "object_conflict",
    );
  }
  stores.maintenance.enqueueEarlier("blob_gc", upload.expiresAt, now);
  return generation;
}

// The existing GC wake will recheck the extended deadline. Never shorten a renewal.
function progressDeadline(upload: Upload, now: number) {
  const deadline = now + V3_UPLOAD_IDLE_MS;
  return deadline > upload.expiresAt ? deadline : undefined;
}

function requireStaged(
  row: StoredObject | null,
  upload: Upload,
  rootGeneration: string,
): asserts row is StoredObject {
  requireObject(
    row &&
      row.state === "staged" &&
      row.ownerEntryId === upload.entryId &&
      row.stagedRootGeneration === rootGeneration,
    "object_not_staged",
  );
}

export function ownedPage(objects: V3ObjectStore, upload: Upload, pageId: string) {
  requireObject(
    upload.memberKind === "page" && objects.ownsPage(upload.rootId, pageId),
    "invalid_parent",
  );
  const page = objects.read(pageId);
  requireObject(
    page?.kind === "page" && page.ownerEntryId === upload.entryId && page.pageMembers !== null,
    "invalid_parent",
  );
  return page;
}

// The caller resolves ownership in this transaction, before deciding whether this is a replay.
export function attachObjectBatch(
  ctx: Reservation,
  input: { transferId: string; parentId: string; batch: number; children: readonly ChildSpec[] },
  now: number,
  newId: () => string,
  target: { upload: Upload; root: StoredObject; page: StoredObject | null },
) {
  const { stores } = ctx;
  const { objects } = stores;
  const { transferId, parentId, children, batch } = input;
  const { upload, root, page } = target;
  const rootGeneration = root.storageGeneration;
  requireObject(Number.isSafeInteger(batch) && batch >= 0);
  requireObject(children.length > 0 && children.length <= MAX_BATCH_CHILDREN);
  requireObject(
    upload.transferId === transferId && upload.phase === "open" && upload.expiresAt > now,
    "upload_not_open",
  );
  requireStaged(root, upload, rootGeneration);
  requireObject(
    upload.memberKind &&
      root.blobId === upload.rootId &&
      root.kind === "manifest" &&
      root.ioUntil === null,
  );
  const direct = parentId === upload.rootId;
  if (direct) {
    requireObject(children.length <= upload.expectedMembers - upload.declaredMembers);
  } else {
    requireStaged(page, upload, rootGeneration);
    requireObject(
      upload.memberKind === "page" &&
        page.blobId === parentId &&
        page.kind === "page" &&
        page.ioUntil === null &&
        page.pageMembers !== null &&
        children.length <= page.pageMembers - objects.countChildren(parentId),
    );
  }

  let size = 0;
  const reuseIds: string[] = [];
  for (const child of children) {
    requireObject(
      child.blobId !== parentId && validChild(child, direct ? upload.memberKind : "block"),
    );
    if (child.intent === "new") {
      size += child.sizeBytes;
    } else {
      reuseIds.push(child.blobId);
    }
  }
  charge(ctx, size);

  const existing = objects.readMany(reuseIds);
  const allocations: Allocation[] = [];
  const revivals: string[] = [];
  const edges: ObjectEdge[] = [];
  for (const child of children) {
    const createdHere = child.intent === "new";
    if (createdHere) {
      allocations.push(allocation(child, upload.entryId, newId()));
    } else {
      const decision = requireReuse(
        existing.get(child.blobId) ?? null,
        child,
        upload.entryId,
        now,
        direct ? undefined : rootGeneration,
      );
      if (decision.kind === "revive") revivals.push(child.blobId);
    }
    edges.push({ parentId, childId: child.blobId, declarationBatch: batch, createdHere });
  }
  requireObject(objects.insertChildren(allocations, rootGeneration, now), "object_conflict");
  objects.revive(revivals);
  objects.addEdges(edges);
  stores.uploads.progress(transferId, {
    declared: direct ? children.length : 0,
    missing: allocations.length,
    expiresAt: progressDeadline(upload, now),
  });
}

export function requireWriteReady(objects: V3ObjectStore, upload: Upload, row: StoredObject) {
  if (row.kind === "block" && row.blobId === upload.rootId)
    requireObject(objects.countChildren(row.blobId) === 0);
  if (row.kind === "page") {
    requireObject(
      row.pageMembers !== null && objects.pageComplete(row.blobId, upload.entryId, row.pageMembers),
      "page_incomplete",
    );
  }
  if (row.kind === "manifest") {
    requireObject(
      upload.missingCount === 1 && upload.declaredMembers === upload.expectedMembers,
      "manifest_incomplete",
    );
  }
}

/** Apply only a verified storage result. The exact generation and observed
 * write deadline prevent a delayed completion from confirming a replacement. */
export function confirmObject(
  stores: Stores,
  input: {
    transferId: string;
    blobId: string;
    generation: string;
    rootGeneration: string;
    sizeBytes: number;
    checksum: Uint8Array;
    ioUntil: number | null;
  },
  now: number,
  // Settlement has already checked these rows in the same transaction.
  target: { row: StoredObject | null; upload: Upload | null },
) {
  const { objects } = stores;
  const { transferId, blobId, generation, rootGeneration, sizeBytes, checksum, ioUntil } = input;
  const { row, upload } = target;
  requireObject(
    row &&
      row.blobId === blobId &&
      row.storageGeneration === generation &&
      row.sizeBytes === sizeBytes &&
      checksum.length === 32,
  );
  requireObject(!row.cipherSha256 || sameBytes(row.cipherSha256, checksum), "checksum_mismatch");
  if (row.state === "live") return false;
  requireObject(
    upload?.transferId === transferId && upload.phase === "open" && upload.expiresAt > now,
    "upload_not_open",
  );
  const root = blobId === upload.rootId ? row : objects.read(upload.rootId);
  requireStaged(root, upload, rootGeneration);
  requireObject(root.blobId === upload.rootId && root.storageGeneration === rootGeneration);
  requireStaged(row, upload, rootGeneration);
  requireObject(row.ioUntil === ioUntil);
  requireWriteReady(objects, upload, row);
  objects.confirm(blobId, checksum, now);
  stores.uploads.progress(transferId, {
    missing: -1,
    sealBlock: row.kind === "block" && blobId === upload.rootId,
    expiresAt: progressDeadline(upload, now),
  });
  return true;
}

type ReleaseStores = Pick<
  CoordinatorStores,
  "objects" | "leases" | "blobReferences" | "maintenance"
>;

function recheckAfterRelease(
  stores: ReleaseStores,
  blobId: string,
  now: number,
  source: "read" | "upload" | "write",
) {
  const retired = stores.blobReferences.retireUnpinned([blobId], now);
  // Closing a read removes its lease outright. A still-referenced root
  // needs no new work. Closed uploads and abandoned writes still need GC.
  if (source !== "read" || retired) stores.maintenance.enqueueEarlier("blob_gc", now, now);
}

/** The caller has authorized cancellation or lease release. Never undo a commit. */
export function releaseRootPin(
  stores: ReleaseStores,
  transferId: string,
  now: number,
  direction: "upload" | "read",
) {
  const rootId = stores.leases.closePin(transferId, now, direction);
  if (!rootId) return false;
  recheckAfterRelease(stores, rootId, now, direction);
  return true;
}

/** Only after storage has definitively stopped writing. A timed-out PUT
 * stays pinned even when its upload and every parent have disappeared. */
export function releaseUnconfirmedWrite(
  stores: ReleaseStores,
  blobId: string,
  generation: string,
  observedUntil: number,
  now: number,
) {
  if (!stores.objects.clearWrite(blobId, generation, observedUntil)) return false;
  recheckAfterRelease(stores, blobId, now, "write");
  return true;
}
