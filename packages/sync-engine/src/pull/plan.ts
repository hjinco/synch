import { planPullPath } from "./paths";

export interface PullCandidate {
  entryId: string;
  updatedSeq: number;
  ownerId: string | null;
  moved: boolean;
  preferLatest: boolean;
}

export interface PullInput {
  entries: readonly PullCandidate[];
  finalWindow: boolean;
}

// Hold the suffix starting at the first blocked change. If that suffix
// contains a path owner, its dependents must wait too.
function firstDeferred(entries: readonly PullCandidate[], sequences: ReadonlyMap<string, number>) {
  const dependents = new Map<string, number[]>();
  let boundary = Infinity;
  for (const { ownerId, moved, preferLatest, updatedSeq } of entries) {
    if (!ownerId || moved || preferLatest) continue;
    if (!sequences.has(ownerId)) {
      boundary = Math.min(boundary, updatedSeq);
      continue;
    }
    const waiting = dependents.get(ownerId) ?? [];
    waiting.push(updatedSeq);
    dependents.set(ownerId, waiting);
  }
  if (boundary === Infinity) return boundary;
  for (const entry of [...entries].sort((a, b) => b.updatedSeq - a.updatedSeq)) {
    if (entry.updatedSeq < boundary) break;
    for (const dependent of dependents.get(entry.entryId) ?? []) {
      boundary = Math.min(boundary, dependent);
    }
  }
  return boundary;
}

export function planPull({ entries, finalWindow }: PullInput) {
  const sequences = new Map(entries.map(item => [item.entryId, item.updatedSeq]));
  const boundary = finalWindow ? Infinity : firstDeferred(entries, sequences);
  return entries.map(({ updatedSeq, ownerId, moved, preferLatest }) => {
    if (updatedSeq >= boundary) return "defer" as const;
    const ownerSequence = ownerId === null ? undefined : sequences.get(ownerId);
    const external = ownerId !== null && (ownerSequence === undefined || ownerSequence >= boundary);
    return planPullPath({
      reserved: false,
      owner: !external ? "none" : moved ? "moved" : "external",
      deferExternal: !finalWindow,
      preferLatest,
    });
  });
}

// Indices refer to the runtime's prepared entries, which may hold file handles.
export function groupPullByResources(keys: readonly (readonly string[])[]): number[][] {
  const parent = keys.map((_, index) => index);
  function root(index: number): number {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  }
  const owners = new Map<string, number>();
  keys.forEach((resources, index) => {
    for (const key of resources) {
      const owner = owners.get(key);
      if (owner !== undefined) parent[root(index)] = root(owner);
      else owners.set(key, index);
    }
  });
  const groups = new Map<number, number[]>();
  keys.forEach((_, index) => {
    const id = root(index);
    const group = groups.get(id) ?? [];
    group.push(index);
    groups.set(id, group);
  });
  return [...groups.values()];
}
