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

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ...details, status: "text", text };
  } catch {
    return { ...details, status: "unavailable", message: "This version is not a UTF-8 text file." };
  }
}

function detectPreviewImageMimeType(bytes: Uint8Array): string | null {
  // Map each signature byte to one character so offsets stay exact even for binary headers.
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.startsWith("WEBP", 8)) return "image/webp";
  if (header.startsWith("ftypavif", 4)) return "image/avif";
  return null;
}
