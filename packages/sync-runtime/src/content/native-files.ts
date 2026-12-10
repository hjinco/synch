import { fileChunkBytes } from "../wasm/bindings.js";
import { LocalFilesChangedError } from "../errors";

interface FileIdentity {
  isFile(): boolean;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface ReadHandle {
  stat(): Promise<FileIdentity>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** Optional host primitives. The sync client owns framing, key separation and verification. */
export interface NativeFileAccess {
  fs: {
    open(path: string, mode: "r"): Promise<ReadHandle>;
    stat(path: string): Promise<FileIdentity>;
  };
  crypto: {
    createHash(name: "sha256"): { update(bytes: Uint8Array): void; digest(encoding: "hex"): string };
    hkdfSync(name: "sha256", key: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): ArrayBuffer;
    createCipheriv(name: "aes-256-gcm", key: Uint8Array, nonce: Uint8Array): {
      setAAD(aad: Uint8Array): void;
      update(bytes: Uint8Array): Uint8Array;
      final(): Uint8Array;
      getAuthTag(): Uint8Array;
    };
  };
  resolve(path: string): string;
}

export async function hashNativeFile(
  host: NativeFileAccess, path: string, size: number, consume?: (chunk: Uint8Array) => void,
): Promise<string> {
  return (await readNativeFile(host, path, size, consume)).hash;
}

/** Events follow the open file's size. Fixed-size envelopes require an exact match.
 * Consumers must finish with each view before the read buffer is reused. */
export async function readNativeFile(
  host: NativeFileAccess, path: string, expectedSize?: number, consume?: (chunk: Uint8Array) => void,
) {
  const filename = host.resolve(path);
  const changedIfMissing = (error: unknown): never => {
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")) throw new LocalFilesChangedError([path]);
    throw error;
  };
  const file = await host.fs.open(filename, "r").catch(changedIfMissing);
  try {
    const before = await file.stat();
    const { size } = before;
    if (!before.isFile() || (expectedSize !== undefined && size !== expectedSize)) {
      throw new LocalFilesChangedError([path]);
    }
    const hash = host.crypto.createHash("sha256");
    const buffer = new Uint8Array(Math.min(size, fileChunkBytes()));
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) throw new LocalFilesChangedError([path]);
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      consume?.(chunk);
      offset += bytesRead;
    }
    const after = await host.fs.stat(filename).catch(changedIfMissing);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new LocalFilesChangedError([path]);
    return { hash: hash.digest("hex"), stat: { size, mtime: Math.floor(before.mtimeMs) } };
  } finally {
    await file.close();
  }
}
