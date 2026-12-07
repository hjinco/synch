import { runPlan } from "../../wasm/runtime";
import { choice, flag, index, list, record } from "../../wasm/values";
import type { SyncStateResources } from "../../state/concurrency/coordinator";
import type { SyncEntryStateRow } from "../../store/records";
import type { PullEntryStateStore } from "../contracts";
import type { StoredItem } from "../manifest/targets";
import { uniqueSyncPaths } from "../types";
import type {
  ContentPlan,
  PlannedEntryState,
  PreparedConflictCopy,
  PreparedPendingConflict,
  PreparedPendingMerge,
  PreparedVaultWrite,
  PullEntryStateManifestItem,
} from "../types";

export interface PreparedManifestApplication {
  plans: ContentPlan[];
  superseded: PullEntryStateManifestItem[];
  skipped: PullEntryStateManifestItem[];
  targets: PullApplicationTargets;

  supersededPathsToRemove: string[];
  pathsToRemove: string[];
  pendingToClear: string[];
  localMerges: Map<PlannedEntryState, Extract<PreparedPendingMerge, { kind: "local" | "keep-source" }>>;
  conflictCopies: PreparedConflictCopy[];
  writes: PreparedVaultWrite[];
}

export class PullApplicationTargets {
  readonly entryStateIds: Set<string>;
  readonly dirtyEntryIds: Set<string>;
  private readonly paths: Set<string>;

  constructor(group: Record<string, unknown>) {
    this.entryStateIds = new Set(strings(group.entryIds));
    this.dirtyEntryIds = new Set(strings(group.dirtyEntryIds));
    this.paths = new Set(strings(group.paths));
  }

  includePendingConflict(conflict: PreparedPendingConflict): void {
    // A pending delete may have no visible path and still needs a lock and rollback.
    this.dirtyEntryIds.add(conflict.pending.entryId);
    if (!("event" in conflict)) return;
    const { originalPath, conflictPath } = conflict.event;
    if (originalPath) this.paths.add(originalPath);
    if (conflictPath) this.paths.add(conflictPath);
  }

  lockResources(): SyncStateResources {
    return { entryIds: [...this.entryStateIds, ...this.dirtyEntryIds], paths: [...this.paths] };
  }
}

function strings(value: unknown): string[] {
  return list(value).map(item => {
    if (typeof item !== "string") throw new Error("Invalid pull resource");
    return item;
  });
}

function selected<T>(items: T[], indices: unknown): T[] {
  return list(indices).map(i => items[index(i, items.length)]);
}

function existingPath({ existing }: Pick<StoredItem, "existing">) {
  if (!existing?.path || existing.deleted) throw new Error("Missing live path for pull cleanup");
  return existing.path;
}

function owner(row: StoredItem["existing"]) {
  return row && { entryId: row.entryId, path: row.path, deleted: row.deleted };
}

function stored({ item, existing }: StoredItem) {
  return { entryId: item.state.entryId, path: item.metadata.path, existing: owner(existing) };
}

function version(row: SyncEntryStateRow["remote"] | SyncEntryStateRow["local"]) {
  if (!row) return null;
  const { path, blobId, hash, deleted } = row;
  return { path, blobId, hash, deleted, revision: "revision" in row ? row.revision : undefined };
}

export async function groupPullApplications(
  store: Pick<PullEntryStateStore, "getEntryStateById">,
  plans: PlannedEntryState[], superseded: StoredItem[], skipped: StoredItem[], readOnly: boolean,
) {
  // The window watches these entry IDs until apply. Keep pending metadata on
  // the host and use the same revision for content and conflict preparation.
  const pendingEntries = new Map<string, SyncEntryStateRow>();
  const snapshots = [];
  for (const plan of plans) {
    const { entryId, revision, blobId } = plan.state;
    const entry = readOnly ? null : await store.getEntryStateById(entryId);
    if (entry?.dirty) pendingEntries.set(entryId, entry);
    snapshots.push({
      entryId, revision, blobId, hash: plan.hash, path: plan.metadata.path, finalPath: plan.finalPath,
      existing: owner(plan.existing), adopted: owner(plan.adoptedLocalEntry?.entry ?? null),
      adoptedMatches: !!plan.adoptedLocalEntry?.hashMatches,
      supersededOwner: owner(plan.supersededPathOwner), moved: !!plan.vaultMove,
      stored: entry && { remote: version(entry.remote), local: version(entry.local), dirty: !!entry.dirty },
    });
  }
  const groups = runPlan("groupPullApplications", {
    readOnly, plans: snapshots,
    superseded: superseded.map(stored),
    skipped: skipped.map(stored),
  });
  return list(groups).map(value => {
    const group = record(value);
    return {
      plans: list(group.plans).map((value): ContentPlan => {
        const item = record(value);
        const plan = plans[index(item.index, plans.length)];
        return {
          ...plan,
          content: choice(item.content, "none", "reuse", "adopt", "download"),
          cacheBase: flag(item.cacheBase),
          pendingEntry: pendingEntries.get(plan.state.entryId) ?? null,
        };
      }),
      superseded: selected(superseded, group.superseded).map(row => row.item),
      skipped: selected(skipped, group.skipped).map(row => row.item),
      targets: new PullApplicationTargets(group),
      pathsToRemove: uniqueSyncPaths(selected(plans, group.remove).map(existingPath)),
      retire: selected(superseded, group.retire).map(existingPath),
      snapshotPaths: strings(group.snapshotPaths),
    };
  });
}
