import type { SyncedEntryMetadata } from "@synch/sync-engine";
import { hashNativeFile, type NativeFileAccess } from "../content/native-files";
import { parseSyncedEntryMetadata, serializeSyncedEntryMetadata } from "../content/content";
import { decodeBase64, encodeBase64, randomBytes, toArrayBuffer } from "@synch/vault-crypto";

const SYNC_METADATA_ENVELOPE_VERSION = 1;
const SYNC_BLOB_ENVELOPE_VERSION = 2;
const METADATA_USAGE = `sync-metadata:v${SYNC_METADATA_ENVELOPE_VERSION}`;
const BLOB_USAGE = `sync-blob:v${SYNC_BLOB_ENVELOPE_VERSION}`;
const AES_GCM_NONCE_BYTES = 12;
const KEY_USAGE_SALT = new Uint8Array();
const SYNC_BLOB_MAGIC = new Uint8Array([0x53, 0x59, 0x4e, 0x42]);
const SYNC_BLOB_VERSION_OFFSET = SYNC_BLOB_MAGIC.byteLength;
const SYNC_BLOB_NONCE_OFFSET = SYNC_BLOB_VERSION_OFFSET + 1;
const SYNC_BLOB_CIPHERTEXT_OFFSET = SYNC_BLOB_NONCE_OFFSET + AES_GCM_NONCE_BYTES;
const AES_GCM_TAG_BYTES = 16;

/** Exact size of the current binary envelope, including its authentication tag. */
export function encryptedSyncBlobSize(plaintextBytes: number): number {
  return SYNC_BLOB_CIPHERTEXT_OFFSET + plaintextBytes + AES_GCM_TAG_BYTES;
}

function keyInfo(usage: string) {
  return new TextEncoder().encode(usage);
}

function createBlobEnvelope(size: number, nonce = randomBytes(AES_GCM_NONCE_BYTES)) {
  const envelope = new Uint8Array(encryptedSyncBlobSize(size));
  envelope.set(SYNC_BLOB_MAGIC);
  envelope[SYNC_BLOB_VERSION_OFFSET] = SYNC_BLOB_ENVELOPE_VERSION;
  envelope.set(nonce, SYNC_BLOB_NONCE_OFFSET);
  return { envelope, nonce, ciphertext: envelope.subarray(SYNC_BLOB_CIPHERTEXT_OFFSET) };
}

export type SyncCryptoErrorCode = "disposed";

export class SyncCryptoError extends Error {
  constructor(
    readonly code: SyncCryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncCryptoError";
  }
}

export type SyncMetadataCryptoContext = {
  entryId: string;
  revision: number;
  op: "upsert" | "delete";
  blobId: string | null;
};

export type SyncBlobCryptoContext = {
  blobId: string;
};

export interface SyncCryptoContext {
  encryptMetadata(
    metadata: SyncedEntryMetadata,
    context: SyncMetadataCryptoContext,
  ): Promise<string>;
  decryptMetadata(
    encryptedMetadata: string,
    context: SyncMetadataCryptoContext,
  ): Promise<SyncedEntryMetadata>;
  encryptFile(host: NativeFileAccess, path: string, size: number, context: SyncBlobCryptoContext): Promise<{ hash: string; encryptedBytes: Uint8Array }>;
  encryptBlob(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  decryptBlob(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  dispose(): void;
}

type EncryptedEnvelope = {
  version: number;
  nonce: string;
  ciphertext: string;
};

export function createSyncCryptoContext(remoteVaultKey: Uint8Array): SyncCryptoContext {
  return new VaultSyncCryptoContext(remoteVaultKey);
}

export async function encryptSyncMetadata(
  remoteVaultKey: Uint8Array,
  metadata: SyncedEntryMetadata,
  context: SyncMetadataCryptoContext,
): Promise<string> {
  return await createSyncCryptoContext(remoteVaultKey).encryptMetadata(metadata, context);
}

export async function decryptSyncMetadata(
  remoteVaultKey: Uint8Array,
  encryptedMetadata: string,
  context: SyncMetadataCryptoContext,
): Promise<SyncedEntryMetadata> {
  return await createSyncCryptoContext(remoteVaultKey).decryptMetadata(
    encryptedMetadata,
    context,
  );
}

export async function encryptSyncBlob(
  remoteVaultKey: Uint8Array,
  plaintext: Uint8Array,
  context: SyncBlobCryptoContext,
): Promise<Uint8Array> {
  return await createSyncCryptoContext(remoteVaultKey).encryptBlob(
    plaintext,
    context,
  );
}

export async function decryptSyncBlob(
  remoteVaultKey: Uint8Array,
  encryptedBlob: Uint8Array,
  context: SyncBlobCryptoContext,
): Promise<Uint8Array> {
  return await createSyncCryptoContext(remoteVaultKey).decryptBlob(
    encryptedBlob,
    context,
  );
}

class VaultSyncCryptoContext implements SyncCryptoContext {
  private importedKey: CryptoKey | null = null;
  private readonly usageKeys = new Map<string, CryptoKey>();
  private disposed = false;

  constructor(private readonly remoteVaultKey: Uint8Array) {}

  async encryptMetadata(
    metadata: SyncedEntryMetadata,
    context: SyncMetadataCryptoContext,
  ): Promise<string> {
    const key = await this.getUsageKey(METADATA_USAGE);
    return await encryptEnvelope(
      key,
      new TextEncoder().encode(serializeSyncedEntryMetadata(metadata)),
      encodeMetadataAad(context),
    );
  }

  async decryptMetadata(
    encryptedMetadata: string,
    context: SyncMetadataCryptoContext,
  ): Promise<SyncedEntryMetadata> {
    const key = await this.getUsageKey(METADATA_USAGE);
    const plaintext = await decryptEnvelope(
      key,
      encryptedMetadata,
      encodeMetadataAad(context),
    );
    return parseSyncedEntryMetadata(new TextDecoder().decode(plaintext));
  }

  /** One v2 authentication tag covers the entire file, including across read boundaries. */
  async encryptFile(host: NativeFileAccess, path: string, size: number, context: SyncBlobCryptoContext) {
    if (this.disposed) throw new SyncCryptoError("disposed", "Sync crypto context has been disposed.");
    const { envelope, nonce, ciphertext } = createBlobEnvelope(size);
    const key = new Uint8Array(host.crypto.hkdfSync("sha256", this.remoteVaultKey, KEY_USAGE_SALT, keyInfo(BLOB_USAGE), 32));
    const cipher = (() => {
      try {
        return host.crypto.createCipheriv("aes-256-gcm", key, nonce);
      } finally {
        key.fill(0);
      }
    })();
    cipher.setAAD(encodeBlobAad(context));
    let offset = 0;
    const append = (bytes: Uint8Array) => {
      ciphertext.set(bytes, offset);
      offset += bytes.length;
    };
    const hash = await hashNativeFile(host, path, size, chunk => append(cipher.update(chunk)));
    append(cipher.final());
    append(cipher.getAuthTag());
    if (offset !== ciphertext.length) throw new Error("Unexpected encrypted file length.");
    return { hash, encryptedBytes: envelope };
  }

  async encryptBlob(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    return await this.encryptBinaryBlobEnvelope(plaintext, context);
  }

  async decryptBlob(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    return await this.decryptBinaryBlobEnvelope(encryptedBlob, context);
  }

  dispose(): void {
    this.disposed = true;
    this.importedKey = null;
    this.usageKeys.clear();
  }

  private async encryptBinaryBlobEnvelope(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    const nonce = randomBytes(AES_GCM_NONCE_BYTES);
    const ciphertext = await encryptAesGcm(
      await this.getUsageKey(BLOB_USAGE),
      plaintext,
      nonce,
      encodeBlobAad(context),
    );
    const output = createBlobEnvelope(plaintext.byteLength, nonce);
    output.ciphertext.set(ciphertext);
    return output.envelope;
  }

  private async decryptBinaryBlobEnvelope(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    const { nonce, ciphertext } = parseBinaryBlobEnvelope(encryptedBlob);
    return await decryptAesGcm(
      await this.getUsageKey(BLOB_USAGE),
      ciphertext,
      nonce,
      encodeBlobAad(context),
    );
  }

  private async getUsageKey(usage: string): Promise<CryptoKey> {
    if (this.disposed) {
      throw new SyncCryptoError("disposed", "Sync crypto context has been disposed.");
    }
    const cached = this.usageKeys.get(usage);
    if (cached) {
      return cached;
    }

    const key = await deriveUsageKey(await this.getImportedKey(), usage);
    this.usageKeys.set(usage, key);
    return key;
  }

  private async getImportedKey(): Promise<CryptoKey> {
    if (!this.importedKey) {
      this.importedKey = await crypto.subtle.importKey(
        "raw",
        toArrayBuffer(this.remoteVaultKey),
        "HKDF",
        false,
        ["deriveKey"],
      );
    }
    return this.importedKey;
  }
}

function aesGcmParams(nonce: Uint8Array, additionalData: Uint8Array): AesGcmParams {
  return {
    name: "AES-GCM",
    iv: toArrayBuffer(nonce),
    additionalData: toArrayBuffer(additionalData),
  };
}

async function encryptEnvelope(
  key: CryptoKey,
  plaintext: Uint8Array,
  additionalData: Uint8Array,
): Promise<string> {
  const nonce = randomBytes(AES_GCM_NONCE_BYTES);
  const ciphertext = await crypto.subtle.encrypt(
    aesGcmParams(nonce, additionalData),
    key,
    toArrayBuffer(plaintext),
  );

  return JSON.stringify({
    version: SYNC_METADATA_ENVELOPE_VERSION,
    nonce: encodeBase64(nonce),
    ciphertext: encodeBase64(new Uint8Array(ciphertext)),
  } satisfies EncryptedEnvelope);
}

async function decryptEnvelope(
  key: CryptoKey,
  serializedEnvelope: string,
  additionalData: Uint8Array,
): Promise<Uint8Array> {
  const envelope = parseEncryptedEnvelope(serializedEnvelope);
  const plaintext = await crypto.subtle.decrypt(
    aesGcmParams(decodeBase64(envelope.nonce), additionalData),
    key,
    toArrayBuffer(decodeBase64(envelope.ciphertext)),
  );

  return new Uint8Array(plaintext);
}

async function encryptAesGcm(
  key: CryptoKey,
  plaintext: Uint8Array,
  nonce: Uint8Array,
  additionalData: Uint8Array,
): Promise<Uint8Array> {
  const ciphertext = await crypto.subtle.encrypt(
    aesGcmParams(nonce, additionalData),
    key,
    toArrayBuffer(plaintext),
  );
  return new Uint8Array(ciphertext);
}

async function decryptAesGcm(
  key: CryptoKey,
  ciphertext: Uint8Array,
  nonce: Uint8Array,
  additionalData: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = await crypto.subtle.decrypt(
    aesGcmParams(nonce, additionalData),
    key,
    // WebCrypto accepts a typed-array view without requiring an ArrayBuffer
    // copy. The runtime input is an ArrayBuffer-backed view, while the
    // TypeScript lib types this API more narrowly than Uint8Array's generic
    // ArrayBufferLike parameter.
    ciphertext as unknown as BufferSource,
  );
  return new Uint8Array(plaintext);
}

async function deriveUsageKey(
  importedKey: CryptoKey,
  usage: string,
): Promise<CryptoKey> {
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(KEY_USAGE_SALT),
      info: keyInfo(usage),
    },
    importedKey,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"],
  );
}

function encodeMetadataAad(context: SyncMetadataCryptoContext): Uint8Array {
  return new TextEncoder().encode(
    [
      "synch.sync-metadata",
      `v${SYNC_METADATA_ENVELOPE_VERSION}`,
      context.entryId,
      String(context.revision),
      context.op,
      context.blobId ?? "",
    ].join("\n"),
  );
}

function encodeBlobAad(context: SyncBlobCryptoContext): Uint8Array {
  return new TextEncoder().encode(
    ["synch.sync-blob", `v${SYNC_BLOB_ENVELOPE_VERSION}`, context.blobId].join("\n"),
  );
}

function parseBinaryBlobEnvelope(value: Uint8Array): {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
} {
  if (value.byteLength < SYNC_BLOB_CIPHERTEXT_OFFSET) {
    throw new Error("Encrypted sync blob v2 payload is too short.");
  }
  for (let index = 0; index < SYNC_BLOB_MAGIC.byteLength; index += 1) {
    if (value[index] !== SYNC_BLOB_MAGIC[index]) {
      throw new Error("Encrypted sync blob v2 payload has an invalid magic header.");
    }
  }
  if (value[SYNC_BLOB_VERSION_OFFSET] !== SYNC_BLOB_ENVELOPE_VERSION) {
    throw new Error(
      `Unsupported sync blob binary envelope version: ${value[SYNC_BLOB_VERSION_OFFSET] ?? "unknown"}.`,
    );
  }
  return {
    nonce: value.subarray(SYNC_BLOB_NONCE_OFFSET, SYNC_BLOB_CIPHERTEXT_OFFSET),
    ciphertext: value.subarray(SYNC_BLOB_CIPHERTEXT_OFFSET),
  };
}

function parseEncryptedEnvelope(
  value: string,
): EncryptedEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("Encrypted sync payload is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Encrypted sync payload must decode to an object.");
  }

  const record = parsed as Partial<EncryptedEnvelope>;
  if (record.version !== SYNC_METADATA_ENVELOPE_VERSION) {
    throw new Error(`Unsupported sync payload version: ${record.version ?? "unknown"}.`);
  }
  if (typeof record.nonce !== "string" || !record.nonce.trim()) {
    throw new Error("Encrypted sync payload is missing a nonce.");
  }
  if (typeof record.ciphertext !== "string" || !record.ciphertext.trim()) {
    throw new Error("Encrypted sync payload is missing ciphertext.");
  }

  return {
    version: record.version,
    nonce: record.nonce,
    ciphertext: record.ciphertext,
  };
}
