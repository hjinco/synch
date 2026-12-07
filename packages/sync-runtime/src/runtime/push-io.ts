import { writeConflictCopy } from "../conflict/conflict-file";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncWorkProgress } from "../diagnostics/work-progress";
import { SyncRealtimeError, type CommitMutationBatchResult, type SyncRealtimeSession } from "../remote/realtime/protocol";
import { syncStateCoordinator, syncStateKeys, withSyncState } from "../state/concurrency/coordinator";
import { isCurrentMutation } from "../store/mutation-version";
import { createAliasLookup } from "../vault/path-aliases";
import { hostTimers } from "@synch/sync-transport/platform";
import type { PushIO, Deferral } from "../wasm/push-ports";
import type { SyncVaultFile } from "../vault/ports";
import { metadata, uploadIO, type FileHandle, type PushMutationDeps, type SyncPushStore } from "./push-storage";

type Rejected = Extract<CommitMutationBatchResult, { status: "rejected" }>;

// Do not coerce network values. In particular, string revisions must never
// authorize clearing a pending mutation or creating a conflict copy.
function revision(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function replyHeader(result: CommitMutationBatchResult & { details?: Partial<Rejected> }) {
  const { mutationId, entryId, status } = result;
  return result.status === "accepted"
    ? { mutationId, entryId, status, revision: revision(result.revision), cursor: revision(result.cursor) }
    : { mutationId, entryId, status, code: result.code,
      expected: revision(result.expectedBaseRevision ?? result.details?.expectedBaseRevision),
      received: revision(result.receivedBaseRevision ?? result.details?.receivedBaseRevision) };
}

interface Run extends PushMutationDeps, FileSyncCallbacks {
  store: SyncPushStore;
  vaultId: string;
  session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">;
  deleteVerification?: { lookupFile(path: string): Promise<SyncVaultFile | null>; reconcile(): Promise<unknown> };
  progress: SyncWorkProgress;
  onProgress: (progress: ReturnType<SyncWorkProgress["snapshot"]>) => Promise<void>;
  shouldYield(): boolean;
  assertUploadAllowed(path: string): void;
  stalled(): Error;
}

function event(file: FileHandle) {
  return { operation: file.mutation.op, path: file.metadata?.path ?? "<unavailable>" };
}

export function createPushIO(deps: Run): PushIO<FileHandle> {
  const { store, session, progress, fileReader } = deps;
  const timers = hostTimers();
  let cancelTimer: (() => void) | undefined;
  let replies: CommitMutationBatchResult[] = [];
  return {
    ...uploadIO(deps, session.maxFileSizeBytes, file => deps.onFileSyncStarted?.(event(file)), id => progress.register([id])),
    interrupted: () => deps.shouldYield(),
    memoryWaiting: () => deps.contentRuntime.hasWaitingReservations,
    timer: ms => new Promise(resolve => {
      const timer = timers.setTimeout(resolve, ms);
      cancelTimer = () => { timers.clearTimeout(timer); resolve(); };
    }),
    cancel() { cancelTimer?.(); cancelTimer = undefined; },
    checkpoint: cursor => store.setCursor(cursor),
    stalled: () => deps.stalled(),
    progress: () => deps.onProgress(progress.snapshot()),
    async read(priority, ids, limit) {
      if (priority) {
        const files: FileHandle[] = [];
        for (const id of ids) {
          if (await store.deferredFiles?.get(id)) continue;
          const mutation = await store.getDirtyEntryMutation(id);
          if (mutation) files.push({ mutation });
        }
        return { files, deferred: [] };
      }
      const rows = await store.listDirtyEntries(limit, new Set(ids));
      const markers = rows.length ? await store.deferredFiles?.getMany(rows.map(row => row.entryId)) : [];
      return { files: rows.map(mutation => ({ mutation })), deferred: markers?.flatMap(row => row ? [row.entryId] : []) ?? [] };
    },
    async reconcile(restored) {
      await deps.deleteVerification?.reconcile();
      for (const { mutation } of restored) {
        if (isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation)) return false;
      }
      return true;
    },
    failed(file, reason) { deps.onFileSyncFailed?.({ ...event(file), reason }); },
    complete(file, revision) {
      progress.complete([file.mutation.mutationId]);
      if (revision !== null) deps.onFileSyncCompleted?.({ ...event(file), revision });
    },
    async verify(files, check) {
      const transfers = await Promise.allSettled(files.flatMap(file => file.upload ? [file.upload.transfer.start("commit")] : []));
      for (const result of transfers) if (result.status === "rejected") throw result.reason;
      const reasons: Deferral[] = files.map(() => null);
      if (!deps.isExcludedAlias && files.every(file => file.mutation.op !== "delete")) return reasons;
      const watch = syncStateCoordinator(store).watch();
      let retained = false;
      const aliasFor = createAliasLookup(fileReader, async () =>
        (await store.listLocalStates()).flatMap(local => local.path && !local.deleted ? [local.path] : []));
      const paths: string[] = [];
      const entryIds: string[] = [];
      try {
        for (const [i, file] of files.entries()) {
          const { mutation } = file;
          if (mutation.op !== "delete") continue;
          const present = await deps.deleteVerification?.lookupFile(metadata(file).path);
          let owner = present ? await store.getLocalStateByPath(present.path) : null;
          if (present && !owner) {
            const alias = await aliasFor(present.path);
            if (alias) owner = await store.getLocalStateByPath(alias);
          }
          const current = isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation);
          reasons[i] = check(current, !!present, !!owner && owner.entryId !== mutation.entryId) ?? null;
          if (!reasons[i] && owner?.path) paths.push(owner.path);
        }
        for (const [i, file] of files.entries()) {
          if (reasons[i]) continue;
          const { path } = metadata(file);
          if (await deps.isExcludedAlias?.(path)) reasons[i] = "excluded";
          else if (file.mutation.op === "delete") {
            entryIds.push(file.mutation.entryId);
            paths.push(path);
          }
        }
        const keys = syncStateKeys({ entryIds, paths });
        watch.assertCurrent(keys);
        // Callbacks and queued microtasks can change a path between verification
        // and dispatch. Keep this batch's watch alive across the Wasm return.
        const first = files.find((_, i) => !reasons[i]);
        if (first && keys.length) {
          first.verification = { check: () => watch.assertCurrent(keys), dispose: () => watch.dispose() };
          retained = true;
        }
        return reasons;
      } finally {
        if (!retained) watch.dispose();
      }
    },
    async send(files) {
      for (const file of files) deps.assertUploadAllowed(metadata(file).path);
      const payload = files.map(({ mutation }) => {
        const { mutationId, entryId, op, baseRevision, blobId, encryptedMetadata } = mutation;
        return { mutationId, entryId, op, baseRevision, blobId, encryptedMetadata };
      });
      const verification = files[0].verification;
      verification?.check();
      verification?.dispose();
      delete files[0].verification;
      const reply = await session.commitMutations(payload);
      replies = reply.results;
      return replies.map(replyHeader);
    },
    forget(id) {
      deps.remotelyStagedBlobIds.delete(id);
      deps.blobRetryCache?.delete(id);
    },
    endTransfer(file, accepted) { file.upload?.transfer.end("commit", accepted); },
    async persist(files, revisions, apply) {
      const writes = files.map((file, i) => {
        const { mutation } = file;
        const acceptedAt = Date.now();
        return {
          mutation, metadata: metadata(file), acceptedRevision: revisions[i], acceptedAt,
          remoteBlobId: mutation.op === "delete" ? null : mutation.blobId,
          localHash: mutation.op === "delete" ? null : mutation.hash,
          remoteCacheBlob: file.upload?.mergeBase(mutation.entryId, acceptedAt) ?? null,
        };
      });
      await withSyncState(store, {
        entryIds: writes.map(item => item.mutation.entryId), paths: writes.map(item => item.metadata.path),
      }, () => apply(store, deps.syncCryptoContext, writes));
    },
    async repair(file, index, action) {
      const result = replies[index];
      if (result.status !== "rejected") throw new Error("Invalid push repair");
      if (action === "fail") throw new SyncRealtimeError(result.code, result.message);
      const { mutation } = file;
      const { path } = metadata(file);
      const { entryId } = mutation;
      return withSyncState(store, { entryIds: [entryId], paths: [path] }, async () => {
        const current = isCurrentMutation(await store.getDirtyEntryMutation(entryId), mutation);
        if (action === "replace") {
          if (current) {
            // History may still pin the old blob. Persist a new authenticated identity before retrying.
            const next = { ...mutation, mutationId: crypto.randomUUID(), blobId: crypto.randomUUID() };
            next.encryptedMetadata = await deps.syncCryptoContext.encryptMetadata(
              { path, hash: mutation.hash }, metadataContextFromPendingMutation(next));
            const local = await store.getLocalStateById(entryId);
            await store.applyReconcileEntryUpdates([{
              entryId, dirty: next, local: local && local.blobId === mutation.blobId && local.hash === mutation.hash
                ? { ...local, blobId: next.blobId } : undefined,
            }]);
          }
          return false;
        }
        if (!current) throw new SyncRealtimeError(result.code, result.message);
        let conflictPath: string | null = null;
        if (action === "copy") {
          if (!deps.conflictFileWriter) throw new Error("Conflict file writer is not configured.");
          conflictPath = await writeConflictCopy(deps.conflictFileWriter, path, await deps.fileReader.readBytes(path), deps.now);
        }
        await store.clearDirtyEntryByMutationId(mutation.mutationId);
        deps.onConflict?.({ entryId, op: mutation.op, originalPath: path, conflictPath });
        return !!conflictPath;
      });
    },
  };
}
