import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { BlobObjectStorage } from "../../../server/modules/sync";
import { ciphertextReader } from "./ciphertext-stream";
import { consumeUploadBody } from "./upload-body";

export class LocalDiskBlobObjectStorage implements BlobObjectStorage {
  private get uploadsDir(): string {
    return path.join(path.resolve(this.baseDir), ".uploads");
  }

  constructor(private readonly baseDir: string) {}

  /** Single-server storage: call before accepting requests, never during uploads.
   * Keep parts inside the blob directory so mount points and symlinks also
   * keep the final rename on the same filesystem. */
  async initialize(): Promise<void> {
    await mkdir(this.uploadsDir, { recursive: true });
    for (const entry of await readdir(this.uploadsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".part")) {
        await rm(path.join(this.uploadsDir, entry.name));
      }
    }
  }

  readonly authoritativeAbsence = true;

  openCiphertext(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
    const reader = ciphertextReader(body, signal);
    const temporaryPath = this.partPath();
    let published = false;
    return {
      prepare: async (_key: string, size: number, checksum: Uint8Array) => {
        await mkdir(this.uploadsDir, { recursive: true });
        await writeDurablePart(temporaryPath, reader.chunks(size, checksum));
      },
      put: async (key: string) => {
        const target = this.resolveKeyPath(key);
        await mkdir(path.dirname(target), { recursive: true });
        await rename(temporaryPath, target);
        published = true;
        await this.ensureDurable(key);
        return "stored" as const;
      },
      close: async () => {
        reader.close();
        if (!published) await this.discardPart(temporaryPath);
      },
    };
  }

  async putCiphertext(key: string, bytes: Uint8Array<ArrayBuffer>) {
    // The caller has verified this private buffer. Only a complete write
    // followed by an atomic rename makes the generation visible.
    await this.writeAtomically(key, async (temp) => {
      await writeDurablePart(temp, bytes);
      return true;
    });
    await this.ensureDurable(key);
    return "stored" as const;
  }

  async ensureDurable(key: string) {
    // Persist the rename and the links to any newly created ancestors.
    // Concurrent mkdir calls can each observe directories created by another
    // writer, so neither writer can rely on its own mkdir result alone.
    const root = path.resolve(this.baseDir);
    let directory = path.dirname(this.resolveKeyPath(key));
    for (;;) {
      const handle = await open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (directory === root) return;
      directory = path.dirname(directory);
    }
  }

  async upload(
    key: string,
    body: ReadableStream<Uint8Array>,
    declaredSizeBytes: number,
  ): Promise<{ size: number; sizeMismatch: boolean }> {
    const stored = await this.writeAtomically(key, async (temporaryPath) => {
      const written = await consumeUploadBody(body, declaredSizeBytes, (readable) =>
        pipeline(
          Readable.fromWeb(readable as unknown as import("node:stream/web").ReadableStream),
          createWriteStream(temporaryPath, { flags: "wx" }),
        ),
      );
      return !written.sizeMismatch;
    });
    return { size: stored ? declaredSizeBytes : 0, sizeMismatch: !stored };
  }

  private async writeAtomically(key: string, write: (temporaryPath: string) => Promise<boolean>) {
    const filePath = this.resolveKeyPath(key);
    await mkdir(path.dirname(filePath), { recursive: true });
    await mkdir(this.uploadsDir, { recursive: true });
    const temporaryPath = this.partPath();
    let completed = false;
    try {
      if (!(await write(temporaryPath))) return false;
      await rename(temporaryPath, filePath);
      completed = true;
      return true;
    } finally {
      if (!completed) await this.discardPart(temporaryPath);
    }
  }

  private partPath() {
    return path.join(this.uploadsDir, `${randomUUID()}.part`);
  }

  private async discardPart(temporaryPath: string) {
    await rm(temporaryPath, { force: true }).catch(() => {
      console.warn("[blob-storage] incomplete upload cleanup failed", { temporaryPath });
    });
  }

  async download(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const filePath = this.resolveKeyPath(key);
    if (!(await pathExists(filePath))) {
      return null;
    }
    return Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>;
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveKeyPath(key), { force: true });
  }

  async deleteMany(keys: readonly string[]): Promise<{ failedKeys: readonly string[] }> {
    const results = await Promise.allSettled(keys.map((key) => this.delete(key)));
    return {
      failedKeys: results.flatMap((result, index) =>
        result.status === "rejected" ? [keys[index]] : [],
      ),
    };
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    await rm(this.resolveKeyPath(prefix), { recursive: true, force: true });
  }

  async exists(key: string): Promise<boolean> {
    return pathExists(this.resolveKeyPath(key));
  }

  private resolveKeyPath(key: string): string {
    const segments = key.split("/");
    if (segments.includes("..")) {
      throw new Error(`blob key must not contain ".." segments: ${key}`);
    }
    // Keep the legacy file "v3" separate. Both IDs are UUIDs, so a dot
    // separates them without creating a directory for every object.
    let diskKey = key;
    if (segments[1] === "v3" && segments.length > 2) {
      const [vault, , directory, id, generation] = segments;
      diskKey =
        segments.length === 5 && id && generation
          ? `${vault}/.v3/${directory}/${id}.${generation}`
          : `${vault}/.v3/${segments.slice(2).join("/")}`;
    }
    const resolvedBase = path.resolve(this.baseDir);
    const resolved = path.resolve(resolvedBase, diskKey);
    if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
      throw new Error(`blob key escapes storage base directory: ${key}`);
    }
    if (
      resolved === resolvedBase ||
      path.relative(resolvedBase, resolved).split(path.sep)[0] === ".uploads"
    ) {
      throw new Error("blob key targets reserved storage directory");
    }
    return resolved;
  }
}

async function writeDurablePart(filePath: string, bytes: Uint8Array | AsyncIterable<Uint8Array>) {
  const file = await open(filePath, "wx");
  try {
    await writeFile(file, bytes);
    // Bun's writeFile ignores the flush option for async iterables.
    // Persist all ciphertext before the atomic rename can publish it.
    await file.sync();
  } finally {
    await file.close();
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
