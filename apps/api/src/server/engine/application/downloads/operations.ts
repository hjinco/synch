import { canonicalId } from "../../domain/identity";
import type {
  ManifestRead,
  MemberQuery,
  ObjectQuery,
  RevisionRef,
} from "../../domain/transfers/download";
import { requireVaultSession } from "../access/vault-session";
import { check } from "../errors";
import type { BlobObjectKeyBuilder, CiphertextStorage } from "../ports/blob-objects";
import type { EngineRuntime } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { MetadataBudget } from "../vault/metadata-budget";
import type { VaultActivity } from "../vault/activity";
import {
  acquireManifest,
  releaseDirect,
  releaseManifest,
  responseDeadline,
  type Context,
  type ReadStores,
} from "./leases";
import { listMembers, resolveRead } from "./path";
import { DownloadResponses } from "./response";
import type { TransferAdmissions } from "../transfers/admission";

type Dependencies = {
  admissions: TransferAdmissions;
  unitOfWork: CoordinatorUnitOfWork<keyof ReadStores>;
  budget?: MetadataBudget;
  runtime: EngineRuntime;
  activity: VaultActivity;
  blobStorage: Pick<CiphertextStorage, "download">;
  objectKeyBuilder: Pick<BlobObjectKeyBuilder, "blobObjectKey">;
  requireSessionAccess: (session: EntrySession) => void;
  requireVaultAccess: (session: EntrySession) => void;
  wake: (vaultId: string) => Promise<void>;
};

export function createDownloads(deps: Dependencies) {
  const { runtime, unitOfWork, activity, wake, admissions } = deps;
  const responses = new DownloadResponses(runtime);

  function execute<T>(
    author: EntrySession,
    action: (ctx: Context) => T extends PromiseLike<unknown> ? never : T,
  ) {
    return unitOfWork.run<T>((stores) => {
      requireVaultSession(author, stores.state, deps.requireSessionAccess);
      return action({ stores, author, budget: deps.budget, now: runtime.now() });
    });
  }

  async function acquire(
    session: EntrySession,
    input: ManifestRead & RevisionRef,
    current?: () => boolean,
  ) {
    const ref = { ...input };
    const author = { ...session };
    // Only an existing reader may bypass a quota hold. This hint never
    // authorizes the operation. The transaction repeats ownership checks.
    const existing =
      activity.isPaused && canonicalId(ref.readId) && unitOfWork.stores.leases.findRead(ref.readId);
    const renewal =
      existing &&
      existing.userId === author.userId &&
      existing.localVaultId === author.localVaultId;
    const admit = (valid?: () => boolean) =>
      activity.run(
        async () => {
          const expiresAt = execute(author, (ctx) => {
            check(!valid || valid(), "read_cancelled");
            return acquireManifest(ctx, ref);
          });
          await wake(author.vaultId);
          return { expiresAt };
        },
        renewal ? "during-quota-pause" : "normal",
      );
    return !current && activity.isPaused && !renewal
      ? admissions.watchRead(author, ref, admit)
      : admit(current);
  }

  function release(author: EntrySession, input: ManifestRead) {
    const ref = { ...input };
    return activity.run(async () => {
      const closed = execute(author, (ctx) => releaseManifest(ctx, ref));
      admissions.cancel(author, ref.readId, ref.rootId);
      if (closed) await Promise.all([responses.stop(ref.readId), wake(author.vaultId)]);
      return closed;
    }, "during-quota-pause");
  }

  function members(session: EntrySession, input: MemberQuery) {
    const author = { ...session };
    const query = { ...input, after: input.after && { ...input.after } };
    return activity.run(() => execute(author, (ctx) => listMembers(ctx, query)));
  }

  function get(
    session: EntrySession,
    input: ObjectQuery,
    signal?: AbortSignal,
    limits?: { kind: "block" | "direct"; maxBytes: number },
  ) {
    const author = { ...session };
    const query = { ...input };
    const direct = query.readId === undefined;
    return activity.run(() => {
      check(!signal?.aborted, "read_cancelled");
      const { lease, key, sizeBytes } = execute(author, (ctx) => {
        const { row, lease } = resolveRead(ctx, query, runtime.newId);
        const { kind, storageGeneration, blobId, sizeBytes } = row;
        // Roll back the lease before opening storage for an unsupported response.
        if (limits) {
          check(limits.kind === "direct" ? direct : kind === limits.kind, "invalid_root_kind");
          check(sizeBytes <= limits.maxBytes, "file_too_large");
        }
        const physical =
          kind !== "whole" && storageGeneration
            ? { kind, generation: storageGeneration }
            : undefined;
        check(kind === "whole" || physical, "invalid_reference");
        const key = deps.objectKeyBuilder.blobObjectKey(author.vaultId, blobId, physical);
        return { lease, key, sizeBytes };
      });
      return responses.stream(lease.readId, {
        direct,
        sizeBytes,
        expiresAt: lease.expiresAt,
        signal,
        armExpiry: direct ? () => wake(author.vaultId) : undefined,
        open(signal) {
          requireAccess(author);
          return deps.blobStorage.download(key, signal);
        },
        refresh: (stopping) =>
          unitOfWork.run((stores) => {
            // A token is checked on each request. The server may keep
            // protecting that same response past the token deadline.
            if (!stopping) requireVaultSession(author, stores.state, deps.requireVaultAccess);
            return responseDeadline({ stores, author, now: runtime.now() }, lease, direct);
          }),
        async release() {
          if (
            direct &&
            unitOfWork.run((stores) => releaseDirect({ stores, author, now: runtime.now() }, lease))
          ) {
            await wake(author.vaultId);
          }
        },
      });
    });
  }

  function requireAccess(author: EntrySession) {
    check(!activity.isClosed, "not_found");
    requireVaultSession(author, unitOfWork.stores.state, deps.requireSessionAccess);
  }

  return { acquire, release, members, get, requireAccess, stopDownloads: () => responses.stop() };
}
