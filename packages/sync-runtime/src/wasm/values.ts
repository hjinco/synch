// Decode the bundled module's results before they can drive vault writes or advance a cursor.
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function record(value: unknown) {
  if (!isRecord(value)) throw new Error("Expected a Wasm decision record");
  return value;
}

export function list(value: unknown, length?: number): unknown[] {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) {
    throw new Error("Invalid Wasm decision list");
  }
  return value;
}

export function choice<T extends string>(value: unknown, ...options: T[]): T {
  for (const option of options) if (value === option) return option;
  throw new Error("Unknown Wasm decision");
}

export function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Expected a Wasm decision flag");
  return value;
}

export function unsigned(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid unsigned integer from Wasm");
  }
  return value;
}

export function index(value: unknown, length: number): number {
  const position = unsigned(value);
  if (position >= length) throw new Error("Invalid Wasm snapshot index");
  return position;
}
