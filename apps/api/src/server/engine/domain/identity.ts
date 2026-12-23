// Match the wire UUID and the SQLite codec without normalizing case-sensitive keys.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function canonicalId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (uuid.test(value) ||
      value === "00000000-0000-0000-0000-000000000000" ||
      value === "ffffffff-ffff-ffff-ffff-ffffffffffff")
  );
}
