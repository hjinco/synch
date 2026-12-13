import { vaultAdapter } from "./wasm-adapter.internal";
import type { PasswordWrapperOptions } from "./crypto";
import type { RemoteVaultKeyDerivationMetadata } from "./types";

export function createArgon2idMetadata(
  overrides: PasswordWrapperOptions["kdfOverrides"] = {},
): RemoteVaultKeyDerivationMetadata {
  return vaultAdapter.metadata(overrides);
}

export async function deriveWrapKey(
  password: string,
  metadata: RemoteVaultKeyDerivationMetadata,
): Promise<CryptoKey> {
  return vaultAdapter.deriveKey(password, metadata);
}
