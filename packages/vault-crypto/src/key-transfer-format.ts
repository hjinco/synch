// Shared by the clients and the standalone API. The server checks framing only.
// X-Wing encapsulation is 1120 bytes. AES-GCM adds a 12-byte IV and 16-byte tag.
export const TRANSFER_VERSION = 2;
export const TRANSFER_ALGORITHM = "x-wing-aes-256-gcm";
export const ENCAPSULATION_BYTES = 1120;
export const IV_BYTES = 12;
const PUBLIC_KEY_BYTES = 1216;
const PAYLOAD_BYTES = ENCAPSULATION_BYTES + IV_BYTES + 32 + 16;

export type KeyTransferEnvelope = {
  version: typeof TRANSFER_VERSION;
  algorithm: typeof TRANSFER_ALGORITHM;
  ciphertext: string;
};

function canonicalBase64(value: string, bytes: number): boolean {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(bytes / 3))
    return false;
  try {
    const binary = atob(value);
    return binary.length === bytes && btoa(binary) === value;
  } catch {
    return false;
  }
}

export function isTransferPublicKey(value: string): boolean {
  return canonicalBase64(value, PUBLIC_KEY_BYTES);
}

export function isTransferCiphertext(value: string): boolean {
  return canonicalBase64(value, PAYLOAD_BYTES);
}
