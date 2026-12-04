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

export const FILE_CHUNK_BYTES = 4 * 1024 ** 2;

/** Reuse one read buffer. Consumers must finish with each view before returning. */
export async function hashNativeFile(
  host: NativeFileAccess, path: string, size: number, consume?: (chunk: Uint8Array) => void,
): Promise<string> {
  const filename = host.resolve(path);
  const changedIfMissing = (error: unknown): never => {
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")) throw new LocalFilesChangedError([path]);
    throw error;
  };
  const file = await host.fs.open(filename, "r").catch(changedIfMissing);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size !== size) throw new LocalFilesChangedError([path]);
    const hash = host.crypto.createHash("sha256");
    const buffer = new Uint8Array(Math.min(size, FILE_CHUNK_BYTES));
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
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}
