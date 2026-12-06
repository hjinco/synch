import type { SyncVaultWriter } from "../vault/ports";
import { ensureParentDirectories } from "../vault/vault-writer";

export type ConflictFileWriter = Pick<SyncVaultWriter, "exists" | "mkdir" | "writeBinary">;

export async function writeConflictCopy(
  writer: ConflictFileWriter,
  path: string,
  bytes: Uint8Array,
  now = Date.now,
): Promise<string> {
  const conflictPath = await getAvailableConflictCopyPath(writer, path, now);
  await ensureParentDirectories(writer, conflictPath);
  await writer.writeBinary(conflictPath, bytes);
  return conflictPath;
}

export async function getAvailableConflictCopyPath(
  writer: Pick<ConflictFileWriter, "exists">,
  path: string,
  now = Date.now,
  reservedPaths?: Set<string>,
): Promise<string> {
  const timestamp = formatConflictTimestamp(now());
  const slashIndex = path.lastIndexOf("/");
  const parent = slashIndex > 0 ? path.slice(0, slashIndex + 1) : "";
  const fileName = path.slice(slashIndex + 1);
  const dotIndex = fileName.lastIndexOf(".");
  const hasExtension = dotIndex > 0;
  const stem = hasExtension ? fileName.slice(0, dotIndex) : fileName;
  const extension = hasExtension ? fileName.slice(dotIndex) : "";
  const baseName = `${parent}${stem}.sync-conflict-${timestamp}`;
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const candidate = `${baseName}${suffix}${extension}`;
    if (reservedPaths?.has(candidate)) continue;
    // Parallel preparations can finish the same existence check before either
    // writes its file. Check and claim the name together after the last await.
    if (await writer.exists(candidate) || reservedPaths?.has(candidate)) continue;
    reservedPaths?.add(candidate);
    return candidate;
  }
}

function formatConflictTimestamp(value: number): string {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}
