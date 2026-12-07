// Decode the bundled module's results before they can drive vault writes or advance a cursor.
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

export function unsigned(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid unsigned integer from Wasm");
  }
  return value;
}
