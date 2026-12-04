// ../../packages/vault-crypto/src/key-transfer-format.ts
var TRANSFER_VERSION = 2;
var TRANSFER_ALGORITHM = "x-wing-aes-256-gcm";
var ENCAPSULATION_BYTES = 1120;
var IV_BYTES = 12;
var PUBLIC_KEY_BYTES = 1216;
var PAYLOAD_BYTES = ENCAPSULATION_BYTES + IV_BYTES + 32 + 16;
function canonicalBase64(value, bytes) {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(bytes / 3))
    return false;
  try {
    const binary = atob(value);
    return binary.length === bytes && btoa(binary) === value;
  } catch {
    return false;
  }
}
function isTransferPublicKey(value) {
  return canonicalBase64(value, PUBLIC_KEY_BYTES);
}
function isTransferCiphertext(value) {
  return canonicalBase64(value, PAYLOAD_BYTES);
}
export {
  ENCAPSULATION_BYTES,
  IV_BYTES,
  TRANSFER_ALGORITHM,
  TRANSFER_VERSION,
  isTransferCiphertext,
  isTransferPublicKey
};
