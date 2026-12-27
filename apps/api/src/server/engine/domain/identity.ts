// Match the wire UUID and the SQLite codec without normalizing case-sensitive keys.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function canonicalId(value: unknown): value is string {
	return typeof value === "string" && (uuid.test(value) ||
		value === "00000000-0000-0000-0000-000000000000" || value === "ffffffff-ffff-ffff-ffff-ffffffffffff");
}

// Canonical UUID strings and their 16-byte values sort identically.
export function compareIds(a: string, b: string): number {
	return a === b ? 0 : a < b ? -1 : 1;
}
