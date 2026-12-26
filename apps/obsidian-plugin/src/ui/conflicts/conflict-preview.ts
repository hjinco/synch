import { toArrayBuffer } from "@synch/vault-crypto";

/** The bytes shown in a comparison, including binary and missing-original cases. */
export interface ConflictFileSnapshot {
  path: string;
  bytes: Uint8Array;
}

export interface ConflictPreview {
  originalFile: ConflictFileSnapshot | null;
  copyFile: ConflictFileSnapshot;
  original: string | null;
  copy: string | null;
  merged: string | null;
}

interface FileDigest {
  path: string;
  digest: Uint8Array;
}

export interface BulkConflictSnapshot {
  kind: "bulk";
  originalFile: FileDigest | null;
  copyFile: FileDigest;
}

export type ConflictSnapshot = ConflictPreview | BulkConflictSnapshot;

// Keep memory bounded when Select all includes large attachments.
async function digestConflictFile(file: ConflictFileSnapshot): Promise<FileDigest> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(file.bytes));
  return { path: file.path, digest: new Uint8Array(digest) };
}

export async function matchesConflictDigest(
  file: ConflictFileSnapshot | null,
  expected: FileDigest | null,
): Promise<boolean> {
  if (!file || !expected) return file === expected;
  return file.path === expected.path &&
    sameConflictBytes((await digestConflictFile(file)).digest, expected.digest);
}

export async function snapshotForBulk(preview: ConflictPreview): Promise<BulkConflictSnapshot> {
  return {
    kind: "bulk",
    originalFile: preview.originalFile ? await digestConflictFile(preview.originalFile) : null,
    copyFile: await digestConflictFile(preview.copyFile),
  };
}

export function decodeConflictText(bytes: Uint8Array): string | null {
  try {
    // Preserve a BOM so a text write can reproduce the original bytes exactly.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

export function sameConflictBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}
