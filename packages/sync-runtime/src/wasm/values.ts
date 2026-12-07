// Decode the bundled module's results before they can advance a cursor.
export function unsigned(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid unsigned integer from Wasm");
  }
  return value;
}
