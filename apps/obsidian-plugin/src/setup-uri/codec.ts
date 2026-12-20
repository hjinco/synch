import {
  decodeBase64,
  encodeBase64,
  randomBytes,
  unwrapRemoteVaultKeyWithPassword,
  wrapRemoteVaultKeyWithPassword,
  type PasswordWrapperOptions,
  type RemoteVaultKeyEnvelope,
} from "@synch/vault-crypto";

import { parseApiBaseUrlInput } from "../config";

export const SETUP_URI_ACTION = "synch-setup";
export const SETUP_URI_PREFIX = `obsidian://${SETUP_URI_ACTION}`;
export const SETUP_URI_VERSION = 1;
export const MAX_SETUP_URI_LENGTH = 1_500;
export const SETUP_URI_BINDING_USER_ID = "setup-uri";

const PASSPHRASE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const GENERATED_PASSPHRASE_GROUP_LENGTH = 4;
const GENERATED_PASSPHRASE_GROUPS = 2;

export class SetupUriError extends Error {
  constructor(
    readonly code:
      | "invalid_uri"
      | "unsupported_version"
      | "payload_too_large"
      | "invalid_payload"
      | "invalid_passphrase"
      | "decryption_failed",
    message: string,
  ) {
    super(message);
    this.name = "SetupUriError";
  }
}

export interface CreateEncryptedSetupUriInput {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  remoteVaultKey: Uint8Array;
  transferPassphrase: string;
  kdfOverrides?: PasswordWrapperOptions["kdfOverrides"];
}

export interface ParsedSetupUriPayload {
  version: 1;
  serverUrl: string;
  serverHost: string;
  vaultId: string;
  vaultName: string;
  envelope: RemoteVaultKeyEnvelope;
}

interface WireSetupPayloadV1 {
  v: 1;
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  envelope: RemoteVaultKeyEnvelope;
}

export interface SetupUriProtocolParams {
  action?: string;
  v?: string;
  payload?: string;
}

export function generateTransferPassphrase(): string {
  const totalChars = GENERATED_PASSPHRASE_GROUP_LENGTH * GENERATED_PASSPHRASE_GROUPS;
  const random = randomBytes(totalChars);
  const chars: string[] = [];
  for (let index = 0; index < totalChars; index += 1) {
    const byte = random[index] ?? 0;
    chars.push(PASSPHRASE_ALPHABET[byte % PASSPHRASE_ALPHABET.length] ?? "a");
  }
  const groups: string[] = [];
  for (let offset = 0; offset < chars.length; offset += GENERATED_PASSPHRASE_GROUP_LENGTH) {
    groups.push(chars.slice(offset, offset + GENERATED_PASSPHRASE_GROUP_LENGTH).join(""));
  }
  return groups.join("-");
}

export async function createEncryptedSetupUri(
  input: CreateEncryptedSetupUriInput,
): Promise<string> {
  const serverUrl = parseApiBaseUrlInput(input.serverUrl, "");
  if (!serverUrl) {
    throw new SetupUriError("invalid_payload", "Server URL is required.");
  }

  const vaultId = input.vaultId.trim();
  if (!vaultId) {
    throw new SetupUriError("invalid_payload", "Vault ID is required.");
  }

  const vaultName = input.vaultName.trim() || vaultId;
  if (input.remoteVaultKey.byteLength !== 32) {
    throw new SetupUriError("invalid_payload", "Vault key must be 32 bytes.");
  }

  const passphrase = validateTransferPassphrase(input.transferPassphrase);
  const envelope = await wrapRemoteVaultKeyWithPassword(passphrase, input.remoteVaultKey, {
    binding: { vaultId, userId: SETUP_URI_BINDING_USER_ID },
    kdfOverrides: input.kdfOverrides,
  });

  const wirePayload: WireSetupPayloadV1 = {
    v: SETUP_URI_VERSION,
    serverUrl,
    vaultId,
    vaultName,
    envelope,
  };

  const encodedPayload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(wirePayload)));
  const uri = `${SETUP_URI_PREFIX}?v=${SETUP_URI_VERSION}&payload=${encodedPayload}`;
  if (uri.length > MAX_SETUP_URI_LENGTH) {
    throw new SetupUriError(
      "payload_too_large",
      `Setup URI exceeds the ${MAX_SETUP_URI_LENGTH}-character limit.`,
    );
  }

  return uri;
}

export function parseSetupUri(
  input: string | SetupUriProtocolParams,
): ParsedSetupUriPayload {
  const { versionRaw, payloadRaw } = extractUriParams(input);

  if (versionRaw !== String(SETUP_URI_VERSION)) {
    throw new SetupUriError(
      "unsupported_version",
      `Unsupported setup URI version "${versionRaw || "unknown"}".`,
    );
  }

  if (!payloadRaw) {
    throw new SetupUriError("invalid_uri", "Setup URI is missing its encrypted payload.");
  }

  let parsedJson: unknown;
  try {
    const bytes = decodeBase64Url(payloadRaw);
    parsedJson = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new SetupUriError("invalid_payload", "Setup URI payload is corrupted or unreadable.");
  }

  if (!isRecord(parsedJson)) {
    throw new SetupUriError("invalid_payload", "Setup URI payload must be a JSON object.");
  }

  if (parsedJson.v !== SETUP_URI_VERSION) {
    throw new SetupUriError("unsupported_version", "Unsupported setup payload version.");
  }

  const rawServerUrl = typeof parsedJson.serverUrl === "string" ? parsedJson.serverUrl : "";
  let serverUrl: string;
  try {
    serverUrl = parseApiBaseUrlInput(rawServerUrl, "");
  } catch {
    throw new SetupUriError("invalid_payload", "Setup URI contains an invalid server URL.");
  }
  if (!serverUrl) {
    throw new SetupUriError("invalid_payload", "Setup URI is missing a valid server URL.");
  }

  const vaultId = typeof parsedJson.vaultId === "string" ? parsedJson.vaultId.trim() : "";
  const vaultName = typeof parsedJson.vaultName === "string" ? parsedJson.vaultName.trim() : "";
  if (!vaultId || !vaultName) {
    throw new SetupUriError("invalid_payload", "Setup URI is missing vault details.");
  }

  if (!isRemoteVaultKeyEnvelope(parsedJson.envelope)) {
    throw new SetupUriError("invalid_payload", "Setup URI is missing a valid encrypted vault key.");
  }

  const serverHost = new URL(serverUrl).host;

  return {
    version: SETUP_URI_VERSION,
    serverUrl,
    serverHost,
    vaultId,
    vaultName,
    envelope: parsedJson.envelope,
  };
}

export async function decryptSetupUriPayload(
  parsed: ParsedSetupUriPayload,
  transferPassphrase: string,
): Promise<Uint8Array> {
  const passphrase = validateTransferPassphrase(transferPassphrase);
  try {
    return await unwrapRemoteVaultKeyWithPassword(passphrase, parsed.envelope, {
      vaultId: parsed.vaultId,
      userId: SETUP_URI_BINDING_USER_ID,
    });
  } catch {
    throw new SetupUriError(
      "decryption_failed",
      "Incorrect transfer passphrase. Could not decrypt the setup payload.",
    );
  }
}

function validateTransferPassphrase(passphrase: string): string {
  if (!passphrase) {
    throw new SetupUriError("invalid_passphrase", "Transfer passphrase is required.");
  }
  if (passphrase !== passphrase.trim()) {
    throw new SetupUriError(
      "invalid_passphrase",
      "Transfer passphrase cannot start or end with spaces.",
    );
  }
  return passphrase;
}

function extractUriParams(
  input: string | SetupUriProtocolParams,
): { versionRaw: string; payloadRaw: string } {
  if (typeof input !== "string") {
    const versionRaw = typeof input.v === "string" ? input.v.trim() : "";
    const payloadRaw = typeof input.payload === "string" ? input.payload.trim() : "";
    const reconstructedLength = `${SETUP_URI_PREFIX}?v=${versionRaw}&payload=${payloadRaw}`.length;
    if (reconstructedLength > MAX_SETUP_URI_LENGTH) {
      throw new SetupUriError(
        "payload_too_large",
        `Setup URI exceeds the ${MAX_SETUP_URI_LENGTH}-character limit.`,
      );
    }
    return { versionRaw, payloadRaw };
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new SetupUriError("invalid_uri", "Enter a setup URI starting with obsidian://synch-setup.");
  }

  if (trimmed.length > MAX_SETUP_URI_LENGTH) {
    throw new SetupUriError(
      "payload_too_large",
      `Setup URI exceeds the ${MAX_SETUP_URI_LENGTH}-character limit.`,
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SetupUriError("invalid_uri", "Setup URI is not a valid obsidian:// link.");
  }

  if (url.protocol !== "obsidian:" || url.host !== SETUP_URI_ACTION) {
    throw new SetupUriError(
      "invalid_uri",
      "Setup URI must start with obsidian://synch-setup.",
    );
  }

  return {
    versionRaw: url.searchParams.get("v")?.trim() ?? "",
    payloadRaw: url.searchParams.get("payload")?.trim() ?? "",
  };
}

function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid base64url characters.");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const remainder = padded.length % 4;
  const base64 = remainder === 0 ? padded : padded + "=".repeat(4 - remainder);
  return decodeBase64(base64);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemoteVaultKeyEnvelope(value: unknown): value is RemoteVaultKeyEnvelope {
  if (!isRecord(value)) return false;
  if (typeof value.version !== "number" || typeof value.keyVersion !== "number") return false;
  if (!isRecord(value.kdf) || !isRecord(value.wrap)) return false;

  const { kdf, wrap } = value;
  return (
    typeof kdf.name === "string" &&
    typeof kdf.memoryKiB === "number" &&
    typeof kdf.iterations === "number" &&
    typeof kdf.parallelism === "number" &&
    typeof kdf.salt === "string" &&
    typeof wrap.algorithm === "string" &&
    typeof wrap.nonce === "string" &&
    typeof wrap.ciphertext === "string"
  );
}
