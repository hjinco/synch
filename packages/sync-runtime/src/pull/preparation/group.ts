import type { SyncVaultAccess } from "../../vault/ports";
import type { ContentReservation } from "../../content/content-runtime";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { PullEntryStateStore, PullWindowOptions } from "../contracts";
import type { PreparedManifestApplication } from "../planning/groups";
import type { PreparedPendingMerge } from "../types";
import { PullBlobPreparer } from "./blobs";
import { PullPendingMutationHandler } from "./pending";

export async function prepareApplicationGroup(
  blobPreparer: Pick<PullBlobPreparer, "prepareGroupBlobs">,
  pendingMutations: Pick<PullPendingMutationHandler, "prepareConflictingPendingMutations" | "prepareSupersededConflict">,
  vault: Pick<SyncVaultAccess, "atomicWrites">,
  store: PullEntryStateStore,
  token: SyncTokenResponse,
  prepared: PreparedManifestApplication,
  reservation: ContentReservation,
  options: PullWindowOptions,
): Promise<void> {
  const blobByPlan = await blobPreparer.prepareGroupBlobs(store, token, prepared.plans, reservation, options.checkSelection);
  const pendingIds = new Set<string>();
  const readOnly = options.mode === "read-only";
  for (const plan of prepared.plans) {
    const blob = blobByPlan.get(plan);
    let merge: PreparedPendingMerge | null = null;
    let pendingMutationId: string | null = null;
    const conflicts = readOnly ? [] : await pendingMutations.prepareConflictingPendingMutations(
      store, plan, blob ?? null, reservation,
    );
    for (const conflict of conflicts) {
      const { pending } = conflict;
      if (pendingIds.has(pending.mutationId)) continue;
      pendingIds.add(pending.mutationId);
      if (pending.entryId === plan.state.entryId) pendingMutationId ??= pending.mutationId;
      if ("merge" in conflict) {
        if (conflict.merge.kind !== "local") prepared.pendingToClear.push(pending.mutationId);
        if (conflict.merge.kind !== "remote") merge = conflict.merge;
      } else {
        prepared.conflictCopies.push(conflict);
      }
      prepared.targets.includePendingConflict(conflict);
    }
    if (merge?.kind === "local" || merge?.kind === "keep-source") prepared.localMerges.set(plan, merge);
    const path = plan.finalPath;
    if (!blob || !path || plan.skipVaultWrite || merge?.kind === "keep-source") continue;
    // Only bidirectional pulls capture the destination for interrupted-write recovery.
    if (!readOnly && !vault.atomicWrites && (!merge || merge.kind === "remote-text")) {
      prepared.writes.push({ path, blob, action: { kind: "journal", pendingMutationId, sourceText: merge?.sourceText } });
    } else {
      prepared.writes.push({ path, blob, action: merge ?? { kind: "write" } });
    }
  }
  if (readOnly) return;
  // A losing managed destination can still have an edited ordinary source.
  for (const { state } of prepared.superseded) {
    const pending = await store.getDirtyEntryMutation(state.entryId);
    if (!pending || pendingIds.has(pending.mutationId)) continue;
    const conflict = await pendingMutations.prepareSupersededConflict(pending, reservation);
    if (conflict) {
      prepared.conflictCopies.push(conflict);
      prepared.targets.includePendingConflict(conflict);
    }
  }
}
