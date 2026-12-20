import type { Mutation } from "./types";

const MAX_METADATA_BYTES = 8 * 1024;
const utf8 = new TextEncoder();

// Apply only to new writes. Older revisions and receipts remain readable.
export function rejectOversizedMetadata(
  mutation: Pick<Mutation, "entryId" | "mutationId" | "encryptedMetadata">,
) {
  const { encryptedMetadata, entryId, mutationId } = mutation;
  // UTF-8 takes at most three bytes per UTF-16 code unit.
  if (encryptedMetadata.length * 3 <= MAX_METADATA_BYTES) return null;
  if (
    encryptedMetadata.length <= MAX_METADATA_BYTES &&
    utf8.encode(encryptedMetadata).length <= MAX_METADATA_BYTES
  )
    return null;
  return {
    status: "rejected",
    code: "metadata_too_large",
    message: "Encrypted metadata exceeds 8 KiB",
    entryId,
    mutationId,
  } as const;
}

// Envelope version 1 belongs to legacy clients, 2 to v3. Content kind
// and encryption key version are independent. Never rewrite the ciphertext.
export function metadataEnvelope(value: string): "legacy" | "v3" | "invalid" {
  let envelope: unknown;
  try {
    envelope = JSON.parse(value);
  } catch {
    // Preserve existing opaque v2 strings, but reject broken JSON envelopes.
    return /^[{["]/.test(value.trimStart()) ? "invalid" : "legacy";
  }
  if (
    !envelope ||
    typeof envelope !== "object" ||
    !("version" in envelope) ||
    !("nonce" in envelope) ||
    typeof envelope.nonce !== "string" ||
    !envelope.nonce.trim() ||
    !("ciphertext" in envelope) ||
    typeof envelope.ciphertext !== "string" ||
    !envelope.ciphertext.trim()
  ) {
    return "invalid";
  }
  if (envelope.version === 1) return "legacy";
  if (envelope.version === 2) return "v3";
  return "invalid";
}
