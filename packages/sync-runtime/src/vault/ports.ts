import type { LocalFileStat } from "@synch/sync-engine";

/** Rule-only decisions are stable until the rules change. An asynchronous
 * decision can depend on the current spelling of a folder on disk. */
export type DeviceFileExclusion = (path: string) => boolean | Promise<boolean>;

export interface SyncVaultWriter {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  writeText(path: string, content: string): Promise<void>;
  writeBinary(path: string, content: Uint8Array): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  remove(path: string): Promise<void>;
  isProtectedVaultPath?(path: string): boolean;
}

export interface SyncVaultFile extends LocalFileStat {
  path: string;
  readBytes(): Promise<Uint8Array>;
}

/** Host filesystem exclusions, distinct from missing files and user filters. */
export interface SyncVaultPathExclusions {
  isExcludedPath?(path: string): Promise<boolean>;
}

export interface SyncVaultPathAliases {
  /** Whether two existing vault paths are alternate spellings of one directory entry. */
  areSameFilePaths?(first: string, second: string): Promise<boolean>;
}

export interface SyncVaultScanner extends SyncVaultPathExclusions, SyncVaultPathAliases {
  listFiles(): Promise<SyncVaultFile[]>;
  /** Return the spelling stored on disk. Throw if absence or spelling is uncertain. */
  lookupFile?(path: string): Promise<SyncVaultFile | null>;
  /** Resolve existing path segments even when a download destination is new. */
  resolvePath?(path: string): Promise<string>;
}

export interface SyncVaultAccess extends SyncVaultWriter, SyncVaultPathExclusions, SyncVaultPathAliases {
  /** Count all siblings, including hidden or excluded files, before renaming a parent. */
  isOnlyChild?(path: string): Promise<boolean>;
  /** Content writes leave either the previous or the complete new file on disk. */
  readonly atomicWrites?: boolean;
  /** Restore files held by an interrupted host write before inspecting the vault. */
  recoverInterruptedWrites?(): Promise<void>;
  /** Install recovery bytes only if the destination still has no file. */
  writeBytesIfAbsent?(path: string, bytes: Uint8Array, operationId: string): Promise<boolean>;
  discardStagedWrite?(operationId: string): Promise<void>;
  statKind?(path: string): Promise<"file" | "folder" | null>;
  /** A text-only host may decode different source bytes to the same string. */
  canCompareTextForWrite?(expected: string | Uint8Array, path: string): boolean;
  writeTextIfUnchanged?(path: string, expected: string | Uint8Array, replacement: string): Promise<boolean>;
  readBytes(path: string): Promise<Uint8Array>;
  getFileSize(path: string): Promise<number>;
}

export interface SyncVaultAdapter extends SyncVaultAccess, SyncVaultScanner {}
