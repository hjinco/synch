import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { decodeBase64, encodeBase64, toArrayBuffer } from "./bytes";
import {
  TRANSFER_VERSION,
  TRANSFER_ALGORITHM,
  ENCAPSULATION_BYTES,
  IV_BYTES,
  isTransferPublicKey,
  isTransferCiphertext,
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
  const { publicKey, secretKey } = xwing.keygen();
  try {
    return {
      publicKey: encodeBase64(publicKey),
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

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

// Each encapsulation supplies a fresh 256-bit key for exactly one AES-GCM message.
async function wrappingKey(secret: Uint8Array, usage: "encrypt" | "decrypt") {
  try {
    return await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(secret),
      "AES-GCM",
      false,
      [usage],
    );
  } finally {
    secret.fill(0);
  }
}

function label(context: KeyTransferContext): Uint8Array<ArrayBuffer> {
  if (
    !context.requestId ||
    !context.vaultId ||
    !context.userId ||
    !Number.isSafeInteger(context.accessVersion) ||
    context.accessVersion < 1
  )
    throw new Error("Invalid transfer context");
  return new Uint8Array(
    new TextEncoder().encode(
      JSON.stringify([
        "synch.vault-key-transfer",
        TRANSFER_VERSION,
        TRANSFER_ALGORITHM,
        context.requestId,
        context.vaultId,
        context.userId,
        context.accessVersion,
      ]),
    ),
  );
}

/** Compare this full code with the recipient through a separate trusted channel. */
export async function keyTransferVerificationCode(
  publicKey: string,
  context: KeyTransferContext,
): Promise<string> {
  const data = join(label(context), receiverBytes(publicKey));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  // 128 bits, grouped for manual comparison. Context and recipient key are bound.
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .match(/.{4}/g)!
    .join("-");
}

export async function encryptVaultKeyForReceiver(
  key: Uint8Array,
  publicKey: string,
  context: KeyTransferContext,
): Promise<KeyTransferEnvelope> {
  if (key.byteLength !== 32) throw new Error("Invalid vault key length");
  const binding = label(context);
  const { cipherText, sharedSecret } = xwing.encapsulate(
    receiverBytes(publicKey),
  );
  const aes = await wrappingKey(sharedSecret, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: join(binding, cipherText) },
    aes,
    toArrayBuffer(key),
  );
  return {
    version: TRANSFER_VERSION,
    algorithm: TRANSFER_ALGORITHM,
    ciphertext: encodeBase64(join(cipherText, iv, new Uint8Array(sealed))),
  };
}

export async function decryptTransferredVaultKey(
  envelope: KeyTransferEnvelope,
  privateKey: string,
  context: KeyTransferContext,
): Promise<Uint8Array> {
  if (
    envelope.version !== TRANSFER_VERSION ||
    envelope.algorithm !== TRANSFER_ALGORITHM ||
    !isTransferCiphertext(envelope.ciphertext)
  )
    throw new Error("Invalid key transfer envelope");

  const payload = decodeBase64(envelope.ciphertext);
  const encapsulation = payload.subarray(0, ENCAPSULATION_BYTES);
  const iv = payload.subarray(
    ENCAPSULATION_BYTES,
    ENCAPSULATION_BYTES + IV_BYTES,
  );
  const sealed = payload.subarray(ENCAPSULATION_BYTES + IV_BYTES);
  const secretKey = decodeBase64(privateKey);
  try {
    const aes = await wrappingKey(
      xwing.decapsulate(encapsulation, secretKey),
      "decrypt",
    );
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv),
          additionalData: join(label(context), encapsulation),
        },
        aes,
        toArrayBuffer(sealed),
      ),
    );
  } finally {
    secretKey.fill(0);
  }
}
