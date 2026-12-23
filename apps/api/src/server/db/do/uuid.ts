import { Buffer } from "node:buffer";
import { sql } from "drizzle-orm";
import { check, customType, type SQLiteColumn } from "drizzle-orm/sqlite-core";
import { uuid } from "../../platform/uuid";

export type StoredId = ArrayBuffer | Uint8Array;

export function encodeId(id: string): Buffer {
  return Buffer.from(uuid.parse(id).replaceAll("-", ""), "hex");
}

export function decodeId(value: StoredId): string {
  if (value.byteLength !== 16) throw new Error("Invalid stored UUID length");
  const bytes = ArrayBuffer.isView(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : Buffer.from(value);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const uuidBlob = customType<{ data: string; driverData: StoredId }>({
  dataType: () => "blob",
  toDriver: encodeId,
  fromDriver: decodeId,
});

export function uuidCheck(column: SQLiteColumn) {
  const valid = sql`typeof(${column}) = 'blob' AND length(${column}) = 16`;
  return check(
    `check_${column.name}_uuid`,
    column.notNull ? valid : sql`${column} IS NULL OR (${valid})`,
  );
}
