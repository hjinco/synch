import { hashBytes } from "@synch/sync-runtime/content";
import {
  type SyncFileRules, filterSyncPaths, isForbiddenVaultPath, isSyncableVaultPath, vaultPathAliasKey,
} from "@synch/sync-runtime/rules";
import type { Plugin, TFile } from "obsidian";

import { toArrayBuffer } from "@synch/vault-crypto";

import {
  createScanYield,
  SyncStateChangedError,
  type SyncVaultAdapter,
  type SyncVaultFile,
} from "@synch/sync-runtime/vault";
import { adapterFile, PATH_BATCH_SIZE, readAdapterBytes, scanAdapterFolder } from "./vault-files";
import { createDirect, finishReplacement, recoverReplacements, recoverySize, replaceAttachment } from "./replacements";
import { hasMoveCapture, moveVerified } from "./verified-move";
import { writeMode } from "./replacements/host-files";
import { copyIfAbsent, readCheckedFile, StorageCheckError } from "./replacements/files";

export class ObsidianSyncVaultAdapter implements SyncVaultAdapter {
  // Scope creation evidence to this adapter. After restart, ownership is unknown.
  private readonly createdFolders = new Map<string, number>();

  constructor(
    private readonly plugin: Plugin,
    private readonly getSyncFileRules: () => SyncFileRules,
    private readonly connection?: () => AbortSignal | null,
    private readonly syncConfig?: (path: string) => boolean,
  ) {}

  // A rule change may arrive while Obsidian is verifying a private copy.
  private allowed(path: string): boolean {
    const dir = vaultPathAliasKey(this.configDir());
    const key = vaultPathAliasKey(path);
    return !key.startsWith(dir + "/") ||
      (!isForbiddenVaultPath(key, dir) && this.syncConfig?.(path) === true);
  }

  // Desktop and mobile share the stat-checked readBinary path, even if
  // the storage adapter also exposes desktop-specific methods.
  get blockReader() {
    const storage = this.plugin.app.vault.adapter;
    return typeof storage.stat === "function" && typeof storage.readBinary === "function"
      ? "snapshot" as const : undefined;
  }

  get blockWrites() {
    const storage = this.plugin.app.vault.adapter;
    const create = this.blockReader !== undefined && typeof storage.copy === "function"
      && typeof storage.writeBinary === "function" && typeof storage.remove === "function"
      && typeof storage.exists === "function" && typeof storage.mkdir === "function";
    const capture = create && typeof storage.rename === "function" && typeof storage.list === "function";
    return {
      create,
      replaceText: typeof storage.process === "function",
      replaceBinary: capture,
      rename: capture,
      remove: capture,
      restoreCapture: capture,
    };
  }

  filterSyncPaths(paths: readonly string[]): Uint8Array {
    return filterSyncPaths(paths, this.getSyncFileRules(), this.configDir());
  }

  isSyncablePath(path: string): boolean {
    return isSyncableVaultPath(path, this.getSyncFileRules(), this.configDir());
  }

  isProtectedVaultPath(path: string): boolean {
    return isForbiddenVaultPath(path, this.configDir());
  }

  async listFiles(): Promise<SyncVaultFile[]> {
    const byPath = new Map<string, SyncVaultFile>();
    // Snapshot names and stats before yielding. A live TFile can be renamed
    // while the next group is waiting to be filtered.
    const files = this.plugin.app.vault.getFiles().map(file => {
      const { path, stat } = file;
      return {
        path,
        mtime: stat.mtime,
        size: stat.size,
        readBytes: () => this.readListedFile(file, path),
      };
    });
    const yieldIfNeeded = createScanYield();
    for (let offset = 0; offset < files.length; offset += PATH_BATCH_SIZE) {
      if (offset > 0) await yieldIfNeeded();
      const paths = files.slice(offset, offset + PATH_BATCH_SIZE).map(file => file.path);
      const included = this.filterSyncPaths(paths);
      for (let i = 0; i < paths.length; i++) {
        if (included[i]) byPath.set(paths[i], files[offset + i]);
      }
    }

    for (const file of await this.listHiddenFiles()) {
      if (!byPath.has(file.path)) byPath.set(file.path, file);
    }
    return [...byPath.values()];
  }

  async listHiddenFiles(): Promise<SyncVaultFile[]> {
    const byPath = new Map<string, SyncVaultFile>();
    const visited = new Set<string>();
    const filterFolders = (paths: readonly string[]) => {
      // A glob matching the probe says nothing about the actual files below it.
      const included = filterSyncPaths(
        paths.map(path => `${path}/__synch_probe__.md`),
        { ...this.getSyncFileRules(), excludedPatterns: [] },
        this.configDir(),
      );
      for (const [index, path] of paths.entries()) {
        if (visited.has(path)) included[index] = 0;
        else if (included[index]) visited.add(path);
      }
      return included;
    };
    for (const folder of this.getSyncFileRules().includedHiddenFolders) {
      if (!filterFolders([folder])[0]) continue;
      await scanAdapterFolder(this.plugin.app.vault.adapter, folder, {
        filterFolders,
        filterFiles: paths => this.filterSyncPaths(paths),
        onFile: file => {
          if (!byPath.has(file.path)) byPath.set(file.path, file);
        },
      });
    }

    return [...byPath.values()];
  }

  private async readListedFile(file: TFile, path: string): Promise<Uint8Array> {
    if (file.path !== path) throw new SyncStateChangedError();
    let bytes: Uint8Array;
    try {
      bytes = await this.readFile(file);
    } catch (error) {
      if (file.path !== path) throw new SyncStateChangedError();
      throw error;
    }
    if (file.path !== path) throw new SyncStateChangedError();
    return bytes;
  }

  async readFile(file: TFile): Promise<Uint8Array> {
    return new Uint8Array(await this.plugin.app.vault.readBinary(file));
  }

  readBytes(path: string): Promise<Uint8Array> {
    return readAdapterBytes(this.plugin.app.vault.adapter, path);
  }

  async statFile(path: string) {
    const stat = await this.plugin.app.vault.adapter.stat(path);
    if (stat?.type !== "file") return null;
    return { size: stat.size, mtime: stat.mtime, ctime: stat.ctime };
  }

  async getFileSize(path: string): Promise<number> {
    const stat = await this.statFile(path);
    if (!stat) throw new Error(`Cannot stat vault file: ${path}`);
    return stat.size;
  }

  async lookupFile(path: string): Promise<SyncVaultFile | null> {
    const stat = await this.statPath(path);
    if (!stat && await this.exists(path)) {
      throw new Error(`Cannot confirm vault file deletion: ${path}`);
    }
    if (stat?.type !== "file") return null;
    const storedPath = await this.storedPath(path, false);
    return adapterFile(this.plugin.app.vault.adapter, storedPath, stat);
  }

  async resolvePath(path: string): Promise<string> {
    return this.storedPath(path, true);
  }

  private async storedPath(path: string, allowMissing: boolean): Promise<string> {
    const adapter = this.plugin.app.vault.adapter;
    const parts = path.split("/");
    let parent = "";
    for (const [index, part] of parts.entries()) {
      const requested = parent ? `${parent}/${part}` : part;
      // Obsidian checks only the basename for a case-sensitive existence lookup.
      if (await adapter.exists(requested, true)) {
        parent = requested;
        continue;
      }
      if (allowMissing && !await adapter.exists(requested)) {
        return [parent, ...parts.slice(index)].filter(Boolean).join("/");
      }
      const listed = await adapter.list(parent);
      const siblings = index === parts.length - 1 ? [...listed.files, ...listed.folders] : listed.folders;
      const key = vaultPathAliasKey(requested);
      const matches = siblings.filter(candidate => vaultPathAliasKey(candidate) === key);
      if (matches.length !== 1) throw new Error(`Cannot resolve vault file spelling: ${path}`);
      parent = matches[0];
    }
    return parent;
  }

  async statKind(path: string): Promise<"file" | "folder" | null> {
    return (await this.statPath(path))?.type ?? null;
  }

  private async statPath(path: string) {
    try {
      return await this.plugin.app.vault.adapter.stat(path);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error &&
          (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
      throw error;
    }
  }

  async exists(path: string): Promise<boolean> {
    return await this.plugin.app.vault.adapter.exists(path);
  }

  async areSameFilePaths(first: string, second: string): Promise<boolean> {
    if (first === second) return true;
    if (vaultPathAliasKey(first) !== vaultPathAliasKey(second)) return false;
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(first) || !await adapter.exists(second)) return false;
    const left = first.split("/");
    const right = second.split("/");
    for (let index = 0; index < left.length; index++) {
      if (left[index] === right[index]) continue;
      // Obsidian's sensitive check compares the basename in its parent directory.
      if (await adapter.exists(left.slice(0, index + 1).join("/"), true) &&
          await adapter.exists(right.slice(0, index + 1).join("/"), true)) return false;
    }
    return true;
  }

  async isOnlyChild(path: string): Promise<boolean> {
    const parts = path.split("/");
    parts.pop();
    const { files, folders } = await this.plugin.app.vault.adapter.list(parts.join("/"));
    return files.length + folders.length === 1 && (files[0] ?? folders[0]) === path;
  }

  async mkdir(path: string): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const track = this.canPrune(path) && !await adapter.exists(path);
    try {
      await adapter.mkdir(path);
    } catch (error) {
      // Sibling downloads can both observe a missing parent before either creates it.
      if (await this.statKind(path) !== "folder" || await this.storedPath(path, false) !== path) throw error;
      return;
    }
    if (track) {
      const stat = await adapter.stat(path).catch(() => null);
      if (stat?.type === "folder" && Number.isFinite(stat.ctime) && stat.ctime > 0) {
        this.createdFolders.set(path, stat.ctime);
      }
    }
  }

  forgetFolder(path: string): void {
    for (const folder of this.createdFolders.keys()) {
      if (folder === path || folder.startsWith(path + "/")) this.createdFolders.delete(folder);
    }
  }

  private canPrune(path: string): boolean {
    const key = vaultPathAliasKey(path);
    const config = vaultPathAliasKey(this.configDir());
    return !path.split("/").some(part => !part || part.startsWith(".")) &&
      key !== config && !key.startsWith(config + "/") && this.isSyncablePath(path + "/note.md");
  }

  async pruneParents(path: string): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    try {
      if (!this.isSyncablePath(path)) return;
      while (path.includes("/")) {
        path = path.slice(0, path.lastIndexOf("/"));
        const created = this.createdFolders.get(path);
        if (created === undefined || !this.canPrune(path)) return;
        const { files, folders } = await adapter.list(path);
        if (files.length || folders.length || await this.storedPath(path, false) !== path) return;
        const stat = await adapter.stat(path);
        if (this.connection?.()?.aborted || this.createdFolders.get(path) !== created ||
            stat?.type !== "folder" || stat.ctime !== created || !this.canPrune(path)) return;
        // The storage operation must also reject a child added after list().
        await adapter.rmdir(path, false);
        this.createdFolders.delete(path);
      }
    } catch {
      // Cleanup is optional. Never retry recursively or fail an applied file change.
    }
  }

  async writeText(path: string, content: string): Promise<void> {
    await this.plugin.app.vault.adapter.write(path, content);
  }

  canCompareTextForWrite(expected: string | Uint8Array): boolean {
    const text = typeof expected === "string" ? expected : new TextDecoder("utf-8", { ignoreBOM: true }).decode(expected);
    // process() decodes malformed bytes to U+FFFD, so it cannot distinguish
    // those bytes from a literal replacement character in a valid note.
    return !text.includes("\uFFFD");
  }

  async writeTextIfUnchanged(path: string, expected: string | Uint8Array, replacement: string): Promise<boolean> {
    const expectedText = typeof expected === "string" ? expected : new TextDecoder("utf-8", { ignoreBOM: true }).decode(expected);
    if (!this.canCompareTextForWrite(expectedText)) return false;
    const changed = new Error("Vault file changed during merge.");
    try {
      await this.plugin.app.vault.adapter.process(path, (current) => {
        if (current !== expectedText || !this.allowed(path)) throw changed;
        return replacement;
      });
      return true;
    } catch (error) {
      if (error === changed || await this.statKind(path) !== "file") return false;
      throw error;
    }
  }

  async writeBinary(path: string, content: Uint8Array): Promise<void> {
    await this.plugin.app.vault.adapter.writeBinary(path, toArrayBuffer(content));
  }

  async replaceBinaryIfUnchanged(
    path: string, expected: string, bytes: Uint8Array, id: string, limit: number,
  ): Promise<boolean> {
    const signal = this.connection?.() ?? undefined;
    const config = path.startsWith(this.configDir() + "/");
    const allowed = config
      ? () => this.allowed(path)
      : () => this.isSyncablePath(path);
    if (signal?.aborted || !allowed()) return false;
    const installed = await replaceAttachment(
      this.plugin.app, id, path, expected, await hashBytes(bytes), bytes, signal, limit, { config, allowed },
    );
    if (installed) await this.finishReplacement(id, Math.max(limit, bytes.length));
    return installed;
  }

  replaceAttachment(id: string, path: string, expected: string, target: string, bytes: Uint8Array, sourceLimit?: number): Promise<boolean> {
    return replaceAttachment(this.plugin.app, id, path, expected, target, bytes, this.connection?.() ?? undefined, sourceLimit);
  }

  finishReplacement(id: string, limit?: number): Promise<void> {
    return finishReplacement(this.plugin.app, id, limit);
  }

  interruptedWriteSize(): Promise<number | null> {
    return recoverySize(this.plugin.app);
  }

  recoverInterruptedWrites(limit?: number): Promise<void> {
    return recoverReplacements(this.plugin.app, limit);
  }

  private createMobileFile(path: string, bytes: Uint8Array, signal?: AbortSignal | null, sha256?: string) {
    return createDirect(this.plugin.app, path, bytes,
      () => !signal?.aborted && !this.isProtectedVaultPath(path) && this.allowed(path), sha256);
  }

  async writeVerifiedBytesIfAbsent(path: string, bytes: Uint8Array, sha256: string): Promise<boolean | undefined> {
    const signal = this.connection?.();
    if (await writeMode(this.plugin.app.vault.adapter) !== "direct") return undefined;
    return this.createMobileFile(path, bytes, signal, sha256);
  }

  async writeBytesIfAbsent(path: string, bytes: Uint8Array, operationId: string): Promise<boolean> {
    const adapter = this.plugin.app.vault.adapter;
    const signal = this.connection?.();
    const mode = await writeMode(adapter);
    if (mode === "unsupported") return false;
    if (mode === "direct") return this.createMobileFile(path, bytes, signal);
    const scratch = this.stagedWritePath(operationId);
    if (await adapter.exists(scratch)) return false;
    let written = false;
    const ownsScratch = async () => {
      const before = await adapter.stat(scratch);
      if (before?.type !== "file" || !Number.isSafeInteger(before.size) || before.size < 0
          || before.size > bytes.length || (written && before.size !== bytes.length)) return false;
      try {
        const { bytes: current } = await readCheckedFile(adapter, scratch, before, "bytes");
        return current.every((byte, index) => byte === bytes[index]);
      } catch (error) {
        if (error instanceof StorageCheckError) return false;
        throw error;
      }
    };
    try {
      await this.writeBinary(scratch, bytes);
      written = true;
      if (!await ownsScratch() || !this.allowed(path)) return false;
      return await copyIfAbsent(adapter, scratch, path);
    } finally {
      // A failed write can leave a prefix. A later edit or a replaced file
      // cannot be identified by the scratch name alone.
      if (await ownsScratch()) await adapter.remove(scratch);
    }
  }

  async discardStagedWrite(operationId: string): Promise<void> {
    const path = this.stagedWritePath(operationId);
    if (await this.exists(path)) await this.plugin.app.vault.adapter.remove(path);
  }

  private stagedWritePath(operationId: string): string {
    const manifest = this.plugin.manifest;
    const dir = manifest.dir ?? `${this.configDir()}/plugins/${manifest.id}`;
    return `${dir}/.synch-write-${encodeURIComponent(operationId)}.tmp`;
  }

  async hasMoveCapture(operation: string): Promise<boolean> {
    return hasMoveCapture(this.plugin.app.vault.adapter, operation);
  }

  async moveVerifiedFile(from: string, to: string | null, hash: string, limit: number, operation: string): Promise<boolean> {
    if (this.isProtectedVaultPath(from) || (to !== null && this.isProtectedVaultPath(to))) return false;
    const moved = await moveVerified(this.plugin.app.vault.adapter, from, to, hash, limit, operation, this.connection?.(),
      () => this.allowed(from) && (to === null || this.allowed(to)));
    if (moved) await this.pruneParents(from);
    return moved;
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.plugin.app.vault.adapter.rename(oldPath, newPath);
    await this.pruneParents(oldPath);
  }

  async remove(path: string): Promise<void> {
    await this.plugin.app.vault.adapter.remove(path);
    await this.pruneParents(path);
  }

  private configDir(): string {
    return this.plugin.app.vault.configDir;
  }
}
