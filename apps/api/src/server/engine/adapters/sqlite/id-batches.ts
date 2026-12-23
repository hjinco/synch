// Durable Objects allow 100 parameters. Leave room for cursors, limits and
// predicates. Deduplicate before splitting to preserve SQL IN semantics.
const IDS_PER_QUERY = 90;

export function idBatches(ids: readonly string[]): string[][] {
  return uniqueBatches(ids, IDS_PER_QUERY);
}

// For primary-key lookups, workerd counts reads of the temporary IN list.
// UNION ALL avoids those reads. Keep compound SELECTs small on Durable SQLite.
export function lookupBatches<Query extends { unionAll(other: Query): unknown }>(
  ids: readonly string[],
  lookup: (id: string) => Query,
): Query[] {
  return uniqueBatches(ids, 5).map(([first, ...rest]) => {
    const query = lookup(first);
    for (const id of rest) query.unionAll(lookup(id));
    return query;
  });
}

function uniqueBatches(ids: readonly string[], size: number): string[][] {
  const unique = [...new Set(ids)];
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    batches.push(unique.slice(i, i + size));
  }
  return batches;
}

// Canonical UUID strings and their 16-byte values sort identically.
export function compareIds(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}
