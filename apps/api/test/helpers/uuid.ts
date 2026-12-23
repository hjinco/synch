import { createHash } from "node:crypto";

// Stable labels let independently constructed messages and expected results
// refer to the same UUID, including across worker and process boundaries.
export function testId(label: string): string {
  const hex = createHash("sha256").update(label).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function testBlobKey(blob: string, vault = "vault-1"): string {
  return `${testId(vault)}/${testId(blob)}`;
}
