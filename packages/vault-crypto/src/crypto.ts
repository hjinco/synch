import { vaultAdapter } from "./wasm-adapter.internal";
import type {
  RemoteVaultKeyDerivationMetadata,
  RemoteVaultKeyEnvelope,
  VaultKeyBinding,
} from "./types";
import { randomBytes } from "./bytes";

const VAULT_KEY_BYTES = 32;

export class VaultPasswordError extends Error {
  constructor(
    readonly code: "required" | "outer_spaces",
    message: string,
  ) {
    super(message);
    this.name = "VaultPasswordError";
  }
}

export interface PasswordWrapperOptions {
  binding?: VaultKeyBinding;
  kdfOverrides?: Partial<
    Pick<RemoteVaultKeyDerivationMetadata, "memoryKiB" | "iterations" | "parallelism">
  >;
}

export interface CreatePasswordWrapperResult {
  envelope: RemoteVaultKeyEnvelope;
  remoteVaultKey: Uint8Array;
}

export async function createPasswordWrappedRemoteVaultKey(
  password: string,
  options: PasswordWrapperOptions = {},
): Promise<CreatePasswordWrapperResult> {
  const remoteVaultKey = randomBytes(VAULT_KEY_BYTES);
  return {
    remoteVaultKey,
    envelope: await wrapRemoteVaultKeyWithPassword(password, remoteVaultKey, options),
  };
}

/** Rewrap an existing data key; a password change must never generate a new one. */
export async function wrapRemoteVaultKeyWithPassword(
  password: string,
  remoteVaultKey: Uint8Array,
  options: PasswordWrapperOptions = {},
): Promise<RemoteVaultKeyEnvelope> {
  return vaultAdapter.wrapKey(normalizePassword(password), remoteVaultKey, options);
}

export async function unwrapRemoteVaultKeyWithPassword(
  password: string,
  envelope: RemoteVaultKeyEnvelope,
  expectedBinding?: VaultKeyBinding,
): Promise<Uint8Array> {
  return vaultAdapter.unwrapKey(normalizePassword(password), envelope, expectedBinding);
}

function normalizePassword(password: string): string {
  if (!password) {
    throw new VaultPasswordError("required", "Password is required.");
  }

  if (password !== password.trim()) {
    throw new VaultPasswordError("outer_spaces", "Password cannot start or end with spaces.");
  }

  return password;
}
