import type { DataAdapter, Stat } from "obsidian";
import type { SyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import { SnapshotMismatch, verifyFileSnapshot } from "@synch/sync-runtime/vault";
import { hashBytes } from "@synch/sync-runtime/content";
import { toArrayBuffer } from "@synch/vault-crypto";

export const PROBES = ".synch/replacements-v1/probes";

// Attachment recovery can run outside a sync session. Keep its log local to this vault.
const logs = new WeakMap<DataAdapter, Pick<SyncDiagnostics, "record">>();

export function logAttachmentReads(
  adapter: DataAdapter,
  diagnostics: Pick<SyncDiagnostics, "record">,
) {
  logs.set(adapter, diagnostics);
  return () => {
    if (logs.get(adapter) === diagnostics) logs.delete(adapter);
  };
}

const storageErrors = {
  INVALID_DIRECTORY: "Cannot use the replacement directory",
  FILE_CHANGED: "File changed during verification",
};

export class StorageCheckError extends Error {
  constructor(readonly code: keyof typeof storageErrors) {
    super(storageErrors[code]);
  }
}

export async function copyIfAbsent(
  adapter: DataAdapter,
  source: string,
  destination: string,
): Promise<boolean> {
  try {
    // DataAdapter.copy rejects an existing destination. rename has no such contract.
    await adapter.copy(source, destination);
    return true;
  } catch (error) {
    // An arbitrary I/O error can mean a partial write, even if the path now exists.
    if (
      typeof error === "object" &&
      error !== null &&
      (("code" in error && error.code === "EEXIST") ||
        ("message" in error && error.message === "Destination file already exists!"))
    )
      return false;
    throw error;
  }
}

export async function ensureDirectory(adapter: DataAdapter, root: string): Promise<void> {
  let path = "";
  for (const component of root.split("/")) {
    path = path ? path + "/" + component : component;
    if (!(await adapter.exists(path))) await adapter.mkdir(path);
    if (!(await adapter.exists(path, true)) || (await adapter.stat(path))?.type !== "folder") {
      throw new StorageCheckError("INVALID_DIRECTORY");
    }
  }
}

export async function digest(
  adapter: DataAdapter,
  path: string,
  limit = Infinity,
): Promise<string | null> {
  const before = await adapter.stat(path);
  if (!before && !(await adapter.exists(path))) return null;
  if (
    before?.type !== "file" ||
    !Number.isSafeInteger(before.size) ||
    before.size < 0 ||
    before.size > limit
  )
    throw new StorageCheckError("FILE_CHANGED");
  const result = await readCheckedFile(adapter, path, before, "hash");
  return result.hash ?? hashBytes(result.bytes);
}

export async function readCheckedFile(
  adapter: DataAdapter,
  path: string,
  before: Stat,
  mode: "hash" | "bytes",
) {
  const diagnostics = path.startsWith(PROBES + "/") ? undefined : logs.get(adapter);
  try {
    return await verifyFileSnapshot(
      path,
      before,
      async () => {
        const stat = await adapter.stat(path);
        return stat?.type === "file" ? stat : null;
      },
      async () => new Uint8Array(await adapter.readBinary(path)),
      mode,
      diagnostics,
    );
  } catch (error) {
    if (error instanceof SnapshotMismatch) throw new StorageCheckError("FILE_CHANGED");
    throw error;
  }
}

// Keep both ends under .synch, but cross a directory boundary as a real move would.
const LIVE = PROBES + "/live";

class ProbeCleanupError extends Error {
  constructor(readonly failure: unknown) {
    super("Could not clean up a diagnostic file");
  }
}

class ProbeFiles {
  private readonly id = crypto.randomUUID();
  readonly live = LIVE + "/" + this.id + ".bin";
  readonly source = PROBES + "/" + this.id + ".source";
  readonly stage = PROBES + "/" + this.id + ".incoming";
  private readonly paths = [this.live, this.source, this.stage];
  private readonly known = new Set<string>();

  constructor(private readonly adapter: DataAdapter) {}

  async prepare(): Promise<void> {
    await ensureDirectory(this.adapter, LIVE);
    for (const path of this.paths) {
      if (await this.adapter.exists(path)) throw new Error("Diagnostic path in use");
    }
  }

  async write(path: string, bytes: Uint8Array, previous?: string): Promise<string> {
    if (!this.paths.includes(path)) throw new Error("Invalid diagnostic path");
    const hash = await hashBytes(bytes);
    const current = await this.read(path);
    if (current !== (previous ?? null)) throw new StorageCheckError("FILE_CHANGED");
    this.known.add(hash);
    await this.adapter.writeBinary(path, toArrayBuffer(bytes));
    return hash;
  }

  async read(path: string): Promise<string | null> {
    if (!this.paths.includes(path)) throw new Error("Invalid diagnostic path");
    return digest(this.adapter, path, 64);
  }

  async cleanup(): Promise<void> {
    let failed: ProbeCleanupError | undefined;
    for (const path of this.paths) {
      try {
        const hash = await this.read(path);
        if (hash !== null && this.known.has(hash)) {
          await this.adapter.remove(path);
          if (await this.adapter.exists(path)) throw new StorageCheckError("FILE_CHANGED");
        }
      } catch (error) {
        // Try the other files as well. Never remove a directory or unknown bytes.
        failed ??= new ProbeCleanupError(error);
      }
    }
    if (failed) throw failed;
  }
}

async function withProbes<T>(
  adapter: DataAdapter,
  run: (files: ProbeFiles) => Promise<T>,
): Promise<T> {
  const files = new ProbeFiles(adapter);
  await files.prepare();
  try {
    return await run(files);
  } finally {
    await files.cleanup();
  }
}

export type CopyObservation =
  | "protected"
  | "unavailable"
  | "overwritten"
  | "accepted"
  | "unexpected";

export function checkCopy(adapter: DataAdapter): Promise<CopyObservation> {
  return withProbes(adapter, async (files) => {
    const { live, stage, source } = files;
    const first = await files.write(stage, crypto.getRandomValues(new Uint8Array(32)));
    const second = await files.write(live, crypto.getRandomValues(new Uint8Array(32)));
    // A provider that rejects every copy cannot restore a moved original.
    let copied: boolean;
    try {
      if (!(await copyIfAbsent(adapter, stage, source))) return "unavailable";
      if ((await files.read(source)) !== first) return "unexpected";
      copied = await copyIfAbsent(adapter, stage, live);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "ENOTSUP" || error.code === "EOPNOTSUPP" || error.code === "ENOSYS")
      )
        return "unavailable";
      throw error;
    }
    // Only a complete overwrite qualifies for the mobile fallback. Missing
    // or corrupted bytes are a storage failure, not a copy policy.
    const destination = await files.read(live);
    if ((await files.read(stage)) !== first) return "unexpected";
    if (copied && destination === first) return "overwritten";
    if (destination !== second) return "unexpected";
    return copied ? "accepted" : "protected";
  });
}
