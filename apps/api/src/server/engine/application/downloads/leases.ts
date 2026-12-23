import type { MetadataBudget } from "../vault/metadata-budget";
import { usableRoot, type BlobRow } from "../../domain/blobs/model";
import { canonicalId } from "../../domain/identity";
import {
  READ_LEASE_MS,
  validRevision,
  type ManifestRead,
  type RevisionRef,
} from "../../domain/transfers/download";
import { releaseRootPin } from "../blobs/v3-objects";
import { check } from "../errors";
import type { ReadLease } from "../ports/lease-store";
import type { EntrySession } from "../ports/session";
import type { CoordinatorStores } from "../ports/unit-of-work";

export type ReadStores = Pick<
  CoordinatorStores,
  "leases" | "blobs" | "objects" | "state" | "maintenance" | "blobReferences"
>;

export type Context = {
  stores: ReadStores;
  budget?: MetadataBudget;
  author: EntrySession;
  now: number;
};

function root({ stores }: Context, { entryId, rootId }: RevisionRef) {
  const row = stores.blobs.readBlob(rootId);
  check(row && usableRoot(row, entryId), "invalid_reference");
  return row;
}

function open({ stores, author, now, budget }: Context, ref: RevisionRef, readId: string) {
  check(stores.leases.referencesRevision(ref, now), "invalid_reference");
  const { localVaultId, userId } = author;
  const { entryId, revision, rootId } = ref;
  const lease = {
    localVaultId,
    userId,
    readId,
    entryId,
    revision,
    rootId,
    expiresAt: now + READ_LEASE_MS,
  };
  const verify = budget?.reader(author.vaultId);
  check(stores.leases.insertRead(lease), "read_conflict");
  stores.maintenance.enqueueEarlier("blob_gc", lease.expiresAt, now);
  verify?.();
  return lease;
}

function owned({ stores, author }: Context, { readId, rootId }: ManifestRead) {
  check(canonicalId(rootId) && canonicalId(readId), "invalid_read");
  const lease = stores.leases.findRead(readId);
  if (lease)
    check(
      lease.rootId === rootId &&
        lease.userId === author.userId &&
        lease.localVaultId === author.localVaultId,
      "read_forbidden",
    );
  return lease;
}

function renew({ stores, now }: Context, lease: ReadLease) {
  const expiresAt = Math.max(lease.expiresAt, now + READ_LEASE_MS);
  if (expiresAt === lease.expiresAt) return expiresAt;
  check(stores.leases.renewRead(lease.readId, expiresAt, now), "read_expired");
  // The earlier durable alarm will recompute the next expiry.
  return expiresAt;
}

export function acquireManifest(ctx: Context, ref: RevisionRef & ManifestRead) {
  check(validRevision(ref), "invalid_read");
  const lease = owned(ctx, ref);
  check(root(ctx, ref).kind === "manifest", "invalid_root_kind");
  if (!lease) return open(ctx, ref, ref.readId).expiresAt;
  check(lease.entryId === ref.entryId && lease.revision === ref.revision, "read_conflict");
  return renew(ctx, lease);
}

export function releaseManifest(ctx: Context, input: ManifestRead) {
  const lease = owned(ctx, input);
  const row = ctx.stores.blobs.readBlob(input.rootId);
  check(!row || row.kind === "manifest", "invalid_root_kind");
  return !!lease && releaseRootPin(ctx.stores, lease.readId, ctx.now, "read");
}

export function leasedManifest(ctx: Context, input: ManifestRead) {
  const lease = owned(ctx, input);
  check(lease && lease.expiresAt > ctx.now, "read_expired");
  const row = root(ctx, lease);
  check(row.kind === "manifest", "invalid_root_kind");
  return { lease, row };
}

export function directRead(ctx: Context, ref: RevisionRef, readId: string) {
  check(validRevision(ref), "invalid_read");
  const row = root(ctx, ref);
  check(row.kind === "whole" || row.kind === "block", "invalid_root_kind");
  return { lease: open(ctx, ref, readId), row };
}

function sameRead(ctx: Context, original: ReadLease) {
  const lease = owned(ctx, original);
  return lease?.entryId === original.entryId && lease.revision === original.revision ? lease : null;
}

// Extending protection for an admitted response does not authorize another GET.
// The original revision may no longer be current or retained.
export function responseDeadline(ctx: Context, original: ReadLease, direct: boolean) {
  const lease = sameRead(ctx, original);
  check(lease && lease.expiresAt > ctx.now, "read_expired");
  return direct ? renew(ctx, lease) : lease.expiresAt;
}

export function releaseDirect(ctx: Context, original: ReadLease) {
  return !!sameRead(ctx, original) && releaseRootPin(ctx.stores, original.readId, ctx.now, "read");
}

export type ReadTarget = { row: BlobRow; lease: ReadLease };
