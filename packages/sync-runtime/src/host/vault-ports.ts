export interface LocalFileStat {
  mtime: number;
  size: number;
}

export interface FileSnapshot extends LocalFileStat {
  ctime?: number;
}

interface FileReads {
  /** Explicit choice for admitted reads. Both modes return a complete file.
   * A bounded reader also enforces the allocation limit during growth. */
  readonly blockReader?: "snapshot" | "bounded";
  /** Enforce maxBytes while reading. Reject a changed source or unconfirmed EOF. */
  readBlock?(path: string, maxBytes: number): Promise<Uint8Array>;
  statFile?(path: string): Promise<FileSnapshot | null>;
}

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

export interface SyncVaultScanner extends FileReads, SyncVaultPathExclusions, SyncVaultPathAliases {
  listFiles(): Promise<SyncVaultFile[]>;
  /** Opt in to metadata polling. Return the dot-folder subset of listFiles,
   * without enumerating ordinary files. Settings are listed separately. */
  listHiddenFiles?(): Promise<SyncVaultFile[]>;
  /** Return the spelling stored on disk. Throw if absence or spelling is uncertain. */
  lookupFile?(path: string): Promise<SyncVaultFile | null>;
  /** Resolve existing path segments even when a download destination is new. */
  resolvePath?(path: string): Promise<string>;
}

export interface SyncVaultAccess extends FileReads, SyncVaultWriter, SyncVaultPathExclusions, SyncVaultPathAliases {
  /** Opt in per operation. The runtime rechecks the base or source before
   * using the conditional writer or applying a verified path change. */
  readonly blockWrites?: {
    readonly create?: boolean;
    readonly replaceText?: boolean;
    readonly replaceBinary?: boolean;
    readonly rename?: boolean;
    readonly remove?: boolean;
    /** Verified removals survive restart and can be restored at another vacant path. */
    readonly restoreCapture?: boolean;
  };
  /** Required if a rename can leave an unpublished file outside the vault listing. */
  hasMoveCapture?(operation: string): Promise<boolean>;
  /** Capture the original and verify the outcome, including after a restart.
   * Equal paths restore a verified capture only if the live name is absent. */
  moveVerifiedFile?(from: string, to: string | null, hash: string, limit: number, operation: string): Promise<boolean>;
  /** Count all siblings, including hidden or excluded files, before renaming a parent. */
  isOnlyChild?(path: string): Promise<boolean>;
  /** Content writes leave either the previous or the complete new file on disk. */
  readonly atomicWrites?: boolean;
  /** Restore files held by an interrupted host write before inspecting the vault. */
  interruptedWriteSize?(): Promise<number | null>;
  recoverInterruptedWrites?(limit?: number): Promise<void>;
  /** Capture, compare and publish without overwriting a later save. */
  replaceAttachment?(operation: string, path: string, expected: string, target: string, bytes: Uint8Array, sourceLimit?: number): Promise<boolean>;
  /** Release the captured file after the entry store commits. */
  finishReplacement?(operation: string, limit?: number): Promise<void>;
  /** Replace a binary asset after checking its captured digest. */
  replaceBinaryIfUnchanged?(path: string, expected: string, bytes: Uint8Array, operation: string, sourceLimit: number): Promise<boolean>;
  /** Install recovery bytes only if the destination still has no file. */
  writeBytesIfAbsent?(path: string, bytes: Uint8Array, operationId: string): Promise<boolean>;
  /** Create and verify a bounded readback against the authenticated SHA-256.
   * Return undefined only if no write was attempted and the caller should use writeBytesIfAbsent. */
  writeVerifiedBytesIfAbsent?(path: string, bytes: Uint8Array, sha256: string): Promise<boolean | undefined>;
  discardStagedWrite?(operationId: string): Promise<void>;
  statKind?(path: string): Promise<"file" | "folder" | null>;
  /** A text-only host may decode different source bytes to the same string. */
  canCompareTextForWrite?(expected: string | Uint8Array, path: string): boolean;
  writeTextIfUnchanged?(path: string, expected: string | Uint8Array, replacement: string): Promise<boolean>;
  readBytes(path: string): Promise<Uint8Array>;
  getFileSize(path: string): Promise<number>;
}

export interface SyncVaultAdapter extends SyncVaultAccess, SyncVaultScanner {}
