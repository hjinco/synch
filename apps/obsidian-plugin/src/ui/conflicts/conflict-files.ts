import { findConflictPaths } from "@synch/sync-runtime/rules";

import type { SynchConflictFile } from "../contracts";

/** Custom per-hunk merged text produced interactively in ConflictPreviewModal. */
export interface CustomMergeConflictAction {
  type: "merge-custom";
  mergedText: string;
}

/** What the user chose for one conflict copy. */
export type ConflictAction =
  | "keep-original"
  | "keep-copy"
  | "merge"
  | CustomMergeConflictAction;

/** Minimal view of a vault file, so this module stays testable without Obsidian. */
export interface ConflictVaultFile {
  path: string;
  stat: { size: number; mtime: number };
}

/**
 * Pair local v2 copies and synced v3 copies with their original paths.
 * A remote deletion can leave the copy as the only surviving version.
 */
export function findConflictFiles(
  files: readonly ConflictVaultFile[],
): SynchConflictFile[] {
  const copies: Array<[ConflictVaultFile, string]> = [];
  const originalSizes = new Map<string, number | null>();
  const batchSize = 500;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    const paths = files.slice(offset, offset + batchSize).map(file => file.path);
    for (const [index, originalPath] of findConflictPaths(paths)) {
      copies.push([files[offset + index], originalPath]);
      originalSizes.set(originalPath, null);
    }
  }
  if (!copies.length) return [];

  // An original may be in another batch. Keep metadata only for paths that
  // actually have a copy, including a zero-byte original.
  for (const file of files) {
    if (originalSizes.has(file.path)) originalSizes.set(file.path, file.stat.size);
  }
  const conflicts = copies.map(([file, originalPath]) => {
    const originalSize = originalSizes.get(originalPath) ?? null;
    return {
      copyPath: file.path,
      originalPath,
      copySize: file.stat.size,
      originalSize,
      originalExists: originalSize !== null,
      modifiedAt: file.stat.mtime,
    };
  });

  // Newest first: the most recent conflict is the one the user is most likely
  // acting on, and conflict copies accumulate over time.
  return conflicts.sort((left, right) => {
    if (left.modifiedAt !== right.modifiedAt) {
      return right.modifiedAt - left.modifiedAt;
    }
    return left.copyPath.localeCompare(right.copyPath);
  });
}