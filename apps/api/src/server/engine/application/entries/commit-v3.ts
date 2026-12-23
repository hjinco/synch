import { rejectOversizedMetadata } from "../../domain/replication/metadata-envelope";
import { sameSocketAuthorization } from "../../domain/access/socket-policy";
import { receiptGcDeadline } from "../../domain/blobs/gc-policy";
import type { MetadataBudget } from "../vault/metadata-budget";
import { planEntryChange } from "../../domain/replication/entry-policy";
import { historyExpiry } from "../../domain/replication/history-policy";
import { revisionConflict } from "../../domain/replication/revision";
import {
  canonicalMutation,
  MAX_COMMIT_MUTATIONS,
  RECEIPT_TTL_MS,
  snapshotV3Mutation,
  type V3Accepted,
  type V3CommitResult,
  type V3Mutation,
  type V3Rejected,
} from "../../domain/replication/v3-mutation";
import { requireVaultSession } from "../access/vault-session";
import { hashRequest, sameBytes } from "../digest";
import { SyncCoordinatorApplicationError } from "../errors";
import { enqueueCommitMaintenance } from "../maintenance/jobs";
import type { MutationReceipt } from "../ports/receipt-store";
import type { EngineRuntime } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { CoordinatorStores, CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { VaultActivity } from "../vault/activity";
import { createMutationBatch } from "./persist-mutation";
import type { PendingPublications, PublicationCheck } from "../transfers/publications";
import { authorizePublication, reject } from "./publication";

type Stores = Pick<
  CoordinatorStores,
  | "state"
  | "entries"
  | "versions"
  | "blobs"
  | "blobReferences"
  | "uploads"
  | "receipts"
  | "maintenance"
>;

type Dependencies = {
  publications: PendingPublications;
  budget?: MetadataBudget;
  unitOfWork: CoordinatorUnitOfWork<keyof Stores>;
  activity: VaultActivity;
  runtime: Pick<EngineRuntime, "now" | "newId">;
  requireSessionAccess: (session: EntrySession) => void;
  wake: (vaultId: string) => Promise<void>;
};

type Prepared = {
  mutation: V3Mutation;
  requestHash: Uint8Array;
  rejection: ReturnType<typeof rejectOversizedMetadata>;
  transfer?: PublicationCheck;
};

async function prepare(mutation: V3Mutation, transfer?: PublicationCheck): Promise<Prepared> {
  const requestHash = await hashRequest(canonicalMutation(mutation));
  return { mutation, requestHash, rejection: rejectOversizedMetadata(mutation), transfer };
}

function accepted(
  mutation: V3Mutation,
  revision: number,
  cursor: number,
  source: number | null,
): V3Accepted {
  const { mutationId, entryId, versionId } = mutation;
  return {
    status: "accepted",
    mutationId,
    entryId,
    revision,
    cursor,
    ...(versionId && source !== null
      ? { restoredFromVersionId: versionId, restoredFromRevision: source }
      : {}),
  };
}

function replay(
  author: EntrySession,
  { mutation, requestHash, transfer }: Prepared,
  receipt: MutationReceipt,
): V3Accepted | V3Rejected {
  if (
    receipt.userId !== author.userId ||
    receipt.entryId !== mutation.entryId ||
    !sameBytes(receipt.requestHash, requestHash) ||
    (transfer?.uploadHash &&
      (!receipt.uploadRequestHash || !sameBytes(receipt.uploadRequestHash, transfer.uploadHash)))
  ) {
    return reject(
      mutation,
      "mutation_conflict",
      "mutation ID already used for a different request",
    );
  }
  return accepted(mutation, receipt.revision, receipt.cursor, receipt.restoreSourceRevision);
}

function applyBatch(
  stores: Stores,
  author: EntrySession,
  batch: Prepared[],
  deps: Dependencies,
): V3CommitResult {
  const { runtime, requireSessionAccess, budget } = deps;
  const session = requireVaultSession(author, stores.state, requireSessionAccess);
  const { currentCursor: initialCursor, versionHistoryRetentionDays } = session;
  const now = runtime.now();
  const admit = budget?.publication(author.vaultId);
  const versionExpiresAt = historyExpiry(now, versionHistoryRetentionDays);
  const expiresAt = now + RECEIPT_TTL_MS;
  const { localVaultId, userId } = author;
  const receipts = stores.receipts.readMany(
    localVaultId,
    batch.map((item) => item.mutation.mutationId),
    now,
  );
  const ids = batch
    .filter((item) => !item.rejection && !receipts.has(item.mutation.mutationId))
    .map((item) => item.mutation.entryId);
  const writes = createMutationBatch(stores, runtime.newId, ids);
  const publication = {
    uploads: stores.uploads,
    versions: stores.versions,
    blobs: writes.references.blobs,
  };
  const pendingReceipts: MutationReceipt[] = [];
  let cursor = initialCursor;
  let gcAt = receiptGcDeadline(expiresAt, now);

  function apply(item: Prepared): V3Accepted | V3Rejected {
    const { mutation, requestHash } = item;
    const { entryId, mutationId, contentRef } = mutation;
    // A successful retry must survive subsequent edits, transfer cleanup
    // and history expiry. Never use the v2 last-mutation shortcut here.
    const receipt = receipts.get(mutationId);
    if (receipt) return replay(author, item, receipt);
    if (item.rejection) return item.rejection;

    const current = writes.readEntry(entryId);
    const conflict = revisionConflict(current, mutation.baseRevision);
    if (conflict) return { ...conflict, mutationId, entryId };
    const proof = authorizePublication(publication, author, mutation, current, now, item.transfer);
    if (proof.status === "rejected") return proof;

    if (!Number.isSafeInteger(cursor + 1)) throw new Error("Commit cursor out of range");
    const change = planEntryChange(
      {
        mutation: { ...mutation, blobId: contentRef?.rootId ?? null },
        current,
        author,
        cursor,
        now,
        versionExpiresAt,
        origin: proof.origin,
      },
      { replay: "receipt", promoteWhole: proof.promoteWhole },
    );
    admit?.(change.entry.encryptedMetadata, change.history?.encryptedMetadata);
    const deadline = writes.persist(change);
    if (deadline !== null) gcAt = Math.min(gcAt, deadline);
    // Move protection from the session to the entry before dropping the pin.
    if (proof.upload) {
      stores.uploads.commit(proof.upload.transferId, now);
      gcAt = now;
    }
    const { revision } = change.result;
    cursor = change.result.cursor;
    const saved: MutationReceipt = {
      localVaultId,
      mutationId,
      userId,
      entryId,
      requestHash,
      expiresAt,
      revision,
      cursor,
      uploadRequestHash: proof.upload?.requestHash ?? null,
      restoreSourceRevision: proof.restoreSourceRevision,
    };
    receipts.set(mutationId, saved);
    pendingReceipts.push(saved);
    return accepted(mutation, revision, cursor, proof.restoreSourceRevision);
  }

  const results = batch.map(apply);
  const broadcastCursor = cursor === initialCursor ? null : cursor;
  if (broadcastCursor !== null) {
    writes.flush();
    stores.receipts.saveMany(pendingReceipts, now);
    stores.state.saveCommit(cursor, now);
    enqueueCommitMaintenance(stores, now, gcAt);
    budget?.verify(author.vaultId, "publication");
  }
  // A replay returns its original checkpoint and never signals new data.
  const acknowledged = results.reduce(
    (highest, result) =>
      result.status === "accepted" ? Math.max(highest, result.cursor) : highest,
    0,
  );
  return { results, cursor: acknowledged || initialCursor, broadcastCursor };
}

// Snapshot nested references before queuing, admission or hashing.
function snapshotBatch(mutations: readonly V3Mutation[]) {
  if (
    !Array.isArray(mutations) ||
    mutations.length < 1 ||
    mutations.length > MAX_COMMIT_MUTATIONS
  ) {
    throw new SyncCoordinatorApplicationError("invalid_mutations");
  }
  return Array.from(mutations, (mutation) => {
    const snapshot = snapshotV3Mutation(mutation);
    if (!snapshot) throw new SyncCoordinatorApplicationError("invalid_mutations");
    return snapshot;
  });
}

export function createV3Commit(deps: Dependencies) {
  const { activity, requireSessionAccess, unitOfWork, wake, publications } = deps;

  function commit(
    session: EntrySession,
    snapshot: V3Mutation[],
    checks: (PublicationCheck | undefined)[],
  ) {
    const author = { ...session };
    return activity.run(async () => {
      requireVaultSession(author, unitOfWork.stores.state, requireSessionAccess);
      const batch = await Promise.all(snapshot.map((m, i) => prepare(m, checks[i])));
      const result = unitOfWork.run((stores) => applyBatch(stores, author, batch, deps));
      if (result.results.some((item) => item.status === "accepted")) await wake(author.vaultId);
      return result;
    });
  }

  // Hold each transfer from receipt of the socket frame, including time
  // spent behind earlier frames, until its commit or rejection.
  function queueCommitV3(session: EntrySession, mutations: readonly V3Mutation[]) {
    const author = { ...session };
    const snapshot = snapshotBatch(mutations);
    const reservations = publications.trackBatch(author, snapshot);
    return {
      run(current: EntrySession) {
        if (!sameSocketAuthorization(author, current))
          throw new SyncCoordinatorApplicationError("invalid_token");
        return commit(current, snapshot, reservations.items);
      },
      release: reservations.release,
    };
  }

  return {
    queueCommitV3,
    async commitV3(
      this: void,
      session: EntrySession,
      { mutations }: { mutations: readonly V3Mutation[] },
    ) {
      const pending = queueCommitV3(session, mutations);
      try {
        return await pending.run(session);
      } finally {
        pending.release();
      }
    },
    async commitBlock(
      session: EntrySession,
      mutation: V3Mutation,
      transfer: Required<PublicationCheck>,
    ) {
      const snapshot = snapshotBatch([mutation]);
      if (!snapshot[0].transferId || snapshot[0].contentRef?.rootKind !== "block") {
        throw new SyncCoordinatorApplicationError("invalid_mutations");
      }
      return commit(session, snapshot, [
        { current: transfer.current, uploadHash: new Uint8Array(transfer.uploadHash) },
      ]);
    },
  };
}
