import { isNeverSyncReservedPath } from "../rules/reserved-paths";
import { decodeUtf8 } from "../content/content";
import type { SyncVaultAccess, SyncVaultWriter } from "./ports";

type VaultDestination = Pick<SyncVaultWriter, "exists" | "mkdir" | "isProtectedVaultPath">;

export async function writeVaultBytes(
  writer: VaultDestination & Pick<SyncVaultWriter, "writeText" | "writeBinary">,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  assertWritableVaultPath(writer, path);
  await ensureParentDirectories(writer, path);
  const text = path.toLowerCase().endsWith(".md") ? decodeUtf8(bytes) : null;
  if (text === null) {
    await writer.writeBinary(path, bytes);
  } else {
    await writer.writeText(path, text);
  }
}

/** Install a prepared Markdown merge only while its source still owns the path. */
export async function replaceVaultTextIfUnchanged(
  vault: SyncVaultAccess,
  path: string,
  expected: string | Uint8Array,
  mergedBytes: Uint8Array,
): Promise<boolean> {
  assertWritableVaultPath(vault, path);
  const replacement = decodeUtf8(mergedBytes);
  if (replacement === null) throw new Error("A prepared text merge must be valid UTF-8.");
  if (vault.writeTextIfUnchanged) {
    return await vault.writeTextIfUnchanged(path, expected, replacement);
  }
  if (!await vault.exists(path)) return false;
  const current = await vault.readBytes(path);
  const matches = typeof expected === "string" ? decodeUtf8(current) === expected :
    expected.length === current.length && expected.every((byte, index) => byte === current[index]);
  if (!matches) return false;
  await vault.writeText(path, replacement);
  return true;
}

export async function writeVaultBinary(
  writer: VaultDestination & Pick<SyncVaultWriter, "writeBinary">,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  assertWritableVaultPath(writer, path);
  await ensureParentDirectories(writer, path);
  await writer.writeBinary(path, bytes);
}

export async function writeVaultBinaryIfAbsent(
  vault: SyncVaultAccess, path: string, bytes: Uint8Array, operationId: string,
): Promise<boolean> {
  assertWritableVaultPath(vault, path);
  await ensureParentDirectories(vault, path);
  if (vault.writeBytesIfAbsent) return await vault.writeBytesIfAbsent(path, bytes, operationId);
  if (await vault.exists(path)) return false;
  await vault.writeBinary(path, bytes);
  return true;
}

export async function renameVaultPath(
  writer: VaultDestination & Pick<SyncVaultWriter, "rename">,
  oldPath: string,
  newPath: string,
): Promise<void> {
  assertWritableVaultPath(writer, oldPath);
  assertWritableVaultPath(writer, newPath);
  await ensureParentDirectories(writer, newPath);
  await writer.rename(oldPath, newPath);
}

export async function removeVaultPathIfExists(
  writer: Pick<SyncVaultWriter, "exists" | "remove" | "isProtectedVaultPath">,
  path: string | null | undefined,
): Promise<boolean> {
  if (!path) return false;
  assertWritableVaultPath(writer, path);
  if (!(await writer.exists(path))) return false;

  await writer.remove(path);
  return true;
}

export function assertWritableVaultPath(
  writer: Pick<SyncVaultWriter, "isProtectedVaultPath">,
  path: string,
): void {
  if (isNeverSyncReservedPath(path) || writer.isProtectedVaultPath?.(path)) {
    throw new Error(`Refusing to modify reserved vault path: ${path}`);
  }
}

export async function ensureParentDirectories(
  writer: Pick<SyncVaultWriter, "exists" | "mkdir">,
  path: string,
): Promise<void> {
  const parts = path.split("/").slice(0, -1);
  let current = "";
  for (const part of parts) {
    if (!part) {
      continue;
    }

    current = current ? `${current}/${part}` : part;
    if (!(await writer.exists(current))) {
      await writer.mkdir(current);
    }
  }
}
