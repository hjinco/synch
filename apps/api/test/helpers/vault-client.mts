// This client runs in the test runner. Production Workers receive only the envelope.
import {
  createKeyTransferReceiver,
  decryptTransferredVaultKey,
  encryptVaultKeyForReceiver,
  decodeBase64,
  encodeBase64,
  type KeyTransferContext,
  type KeyTransferEnvelope,
} from "../../web/vendor/vault-crypto.js";

export type VaultClientRequest =
  | { op: "receiver" }
  | { op: "seal"; publicKey: string; key: string; context: KeyTransferContext }
  | { op: "open"; privateKey: string; envelope: KeyTransferEnvelope; context: KeyTransferContext };

export async function runVaultClient(request: VaultClientRequest) {
  switch (request.op) {
    case "receiver":
      return createKeyTransferReceiver();
    case "seal":
      return encryptVaultKeyForReceiver(
        decodeBase64(request.key),
        request.publicKey,
        request.context,
      );
    case "open":
      return encodeBase64(
        await decryptTransferredVaultKey(request.envelope, request.privateKey, request.context),
      );
  }
}
