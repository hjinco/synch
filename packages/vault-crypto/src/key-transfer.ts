import { vaultAdapter } from "./wasm-adapter.internal";
import { decodeBase64, encodeBase64, randomBytes } from "./bytes";
import {
  isTransferPublicKey,
  type KeyTransferEnvelope,
} from "./key-transfer-format";
export {
  isTransferPublicKey,
  type KeyTransferEnvelope,
} from "./key-transfer-format";

export type KeyTransferContext = {
  requestId: string;
  vaultId: string;
  userId: string;
  accessVersion: number;
};

/** Only the recipient stores the request-specific private seed. */
export function createKeyTransferReceiver() {
  const secretKey = randomBytes(32);
  try {
    return {
      publicKey: encodeBase64(vaultAdapter.receiverPublicKey(secretKey)),
      privateKey: encodeBase64(secretKey),
    };
  } finally {
    secretKey.fill(0);
  }
}

function receiverBytes(value: string) {
  if (!isTransferPublicKey(value)) throw new Error("Unsupported receiver key");
  return decodeBase64(value);
}

/** Compare this full code with the recipient through a separate trusted channel. */
export async function keyTransferVerificationCode(
  publicKey: string,
  context: KeyTransferContext,
): Promise<string> {
  return vaultAdapter.verificationCode(receiverBytes(publicKey), context);
}

export async function encryptVaultKeyForReceiver(
  key: Uint8Array,
  publicKey: string,
  context: KeyTransferContext,
): Promise<KeyTransferEnvelope> {
  return vaultAdapter.sealTransfer(key, receiverBytes(publicKey), context);
}

export async function decryptTransferredVaultKey(
  envelope: KeyTransferEnvelope,
  privateKey: string,
  context: KeyTransferContext,
): Promise<Uint8Array> {
  const secretKey = decodeBase64(privateKey);
  try {
    return await vaultAdapter.openTransfer(secretKey, context, envelope);
  } finally {
    secretKey.fill(0);
  }
}
