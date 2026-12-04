import { decryptSyncBlob } from "../crypto/crypto";
import type { EntryVersion } from "../remote/realtime/protocol";
import type { SyncEntryVersionPreview, SyncVersionHistoryServiceDeps } from "./contracts";
import { decryptVersionMetadata } from "./versions";

const VERSION_PREVIEW_UNAVAILABLE_MESSAGE = "This version has no previewable content.";

export async function previewEntryVersion(
  deps: Pick<SyncVersionHistoryServiceDeps, "getRemoteVaultKey" | "getSyncToken" | "blobClient" | "contentRuntime">,
  entryId: string,
  version: EntryVersion | null,
  fallbackPath: string,
): Promise<SyncEntryVersionPreview> {
  if (version?.op !== "upsert" || !version.blobId) {
    return {
      status: "unavailable",
      path: fallbackPath,
      reason: version?.reason ?? null,
      capturedAt: version?.capturedAt ?? null,
      message: VERSION_PREVIEW_UNAVAILABLE_MESSAGE,
    };
  }

  const metadata = await decryptVersionMetadata(deps, entryId, version);
  const token = await deps.getSyncToken();
  const encryptedBytes = await deps.blobClient.downloadBlob(
    token.vaultId,
    version.blobId,
  );
  const plaintext = await decryptSyncBlob(
    deps.getRemoteVaultKey(),
    encryptedBytes,
    { blobId: version.blobId },
  );
  const { bytes, hash } = await deps.contentRuntime.hashAndReturnBytes(plaintext);
  if (metadata.hash !== hash) {
    throw new Error("Version preview hash does not match metadata.");
  }

  const details = { path: metadata.path, reason: version.reason, capturedAt: version.capturedAt };
  const mimeType = detectPreviewImageMimeType(bytes);
  if (mimeType) return { ...details, status: "image", mimeType, bytes };

  const text = decodeUtf8Text(bytes);
  if (text === null) {
    return { ...details, status: "unavailable", message: "This version is not a UTF-8 text file." };
  }
  return { ...details, status: "text", text };
}

function decodeUtf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function detectPreviewImageMimeType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    bytes[11] === 0x66
  ) {
    return "image/avif";
  }

  return null;
}
