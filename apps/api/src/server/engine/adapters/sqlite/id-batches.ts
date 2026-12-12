// Durable Objects allow 100 parameters. Leave room for cursors, limits and
// predicates. Deduplicate before splitting to preserve SQL IN semantics.
const IDS_PER_QUERY = 90;

export function idBatches(ids: readonly string[]): string[][] {
	const unique = [...new Set(ids)];
	const batches: string[][] = [];
	for (let i = 0; i < unique.length; i += IDS_PER_QUERY) {
		batches.push(unique.slice(i, i + IDS_PER_QUERY));
	}
	return batches;
}

// Canonical UUID strings and their 16-byte values sort identically.
export function compareIds(a: string, b: string): number {
	return a === b ? 0 : a < b ? -1 : 1;
}
