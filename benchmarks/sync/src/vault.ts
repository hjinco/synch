import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { SyncVaultAdapter, SyncVaultFile } from "@synch/sync-runtime/vault";

/** Ordinary filesystem mutations, with no overlay or retained file contents. */
export class FilesystemVault implements SyncVaultAdapter {
  readonly io = { readCalls: 0, readBytes: 0, statCalls: 0, writeCalls: 0, writtenBytes: 0 };
  onCreated?: (path: string) => void;
  readonly blockReader = "snapshot";
  readonly blockWrites = { create: true, replaceBinary: true, replaceText: true };
  constructor(readonly directory: string) {}
  path(path: string) {
    const root = resolve(this.directory),
      result = resolve(root, path);
    if (!result.startsWith(root + sep)) throw new Error(`Unsafe vault path: ${path}`);
    return result;
  }
  async readBytes(path: string) {
    const bytes = new Uint8Array(await readFile(this.path(path)));
    this.io.readCalls++;
    this.io.readBytes += bytes.byteLength;
    return bytes;
  }
  async statFile(path: string) {
    this.io.statCalls++;
    const info = await stat(this.path(path));
    return { size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs };
  }
  async getFileSize(path: string) {
    return (await this.statFile(path)).size;
  }
  async exists(path: string) {
    try {
      await this.statFile(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async mkdir(path: string) {
    await mkdir(this.path(path), { recursive: true });
  }
  async writeBytesIfAbsent(path: string, bytes: Uint8Array) {
    await mkdir(dirname(this.path(path)), { recursive: true });
    try {
      await writeFile(this.path(path), bytes, { flag: "wx" });
      this.io.writeCalls++;
      this.io.writtenBytes += bytes.byteLength;
      this.onCreated?.(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }
  // A benchmark worker is the sole writer of its temporary vault.
  canCompareTextForWrite() {
    return true;
  }
  async writeTextIfUnchanged(path: string, expected: string | Uint8Array, text: string) {
    const current = await this.readBytes(path);
    if (
      !Buffer.from(current.buffer, current.byteOffset, current.byteLength).equals(
        typeof expected === "string" ? Buffer.from(expected) : expected,
      )
    )
      return false;
    await this.writeText(path, text);
    return true;
  }
  async replaceBinaryIfUnchanged(
    path: string,
    expected: string,
    bytes: Uint8Array,
    _operation: string,
    limit: number,
  ) {
    if ((await this.getFileSize(path)) > limit) return false;
    if (
      createHash("sha256")
        .update(await this.readBytes(path))
        .digest("hex") !== expected
    )
      return false;
    await this.writeBinary(path, bytes);
    return true;
  }
  async writeBinary(path: string, bytes: Uint8Array) {
    await mkdir(dirname(this.path(path)), { recursive: true });
    await writeFile(this.path(path), bytes);
    this.io.writeCalls++;
    this.io.writtenBytes += bytes.byteLength;
  }
  async writeText(path: string, text: string) {
    await this.writeBinary(path, new TextEncoder().encode(text));
  }
  async remove(path: string) {
    await rm(this.path(path), { force: true });
  }
  async rename(from: string, to: string) {
    await mkdir(dirname(this.path(to)), { recursive: true });
    await rename(this.path(from), this.path(to));
  }
  async listFiles(): Promise<SyncVaultFile[]> {
    const files: SyncVaultFile[] = [];
    const walk = async (prefix: string) => {
      for (const entry of await readdir(prefix ? this.path(prefix) : this.directory, {
        withFileTypes: true,
      })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) {
          const info = await this.statFile(path);
          files.push({
            path,
            size: info.size,
            mtime: info.mtime,
            readBytes: () => this.readBytes(path),
          });
        }
      }
    };
    await walk("");
    return files;
  }
}
