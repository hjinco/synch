import { createVaultBindings } from "./wasm/vault-bindings.js";
import { importAesKey, vaultWebCryptoHost as host } from "./web-host.internal";
import type { PasswordWrapperOptions } from "./crypto";
import type { KeyTransferContext, KeyTransferEnvelope } from "./key-transfer";
import type {
  RemoteVaultKeyDerivationMetadata,
  RemoteVaultKeyEnvelope,
  VaultKeyBinding,
} from "./types";

/** wasm-bindgen copies the input into Rust-owned memory when the binding is called. */
function withPasswordBytes<T>(password: string, operation: (encoded: Uint8Array) => T): T {
  const encoded = new TextEncoder().encode(password);
  try {
    return operation(encoded);
  } finally {
    encoded.fill(0);
  }
}

// Each operation gets a fresh WASM instance; createVaultBindings caches the compiled module.
export const vaultAdapter = {
  metadata(overrides: PasswordWrapperOptions["kdfOverrides"]): RemoteVaultKeyDerivationMetadata {
    const metadata = createVaultBindings().kdf_metadata(JSON.stringify(overrides ?? {}));
    return JSON.parse(metadata) as RemoteVaultKeyDerivationMetadata;
  },

  async deriveKey(
    password: string,
    metadata: RemoteVaultKeyDerivationMetadata,
  ): Promise<CryptoKey> {
    const raw = withPasswordBytes(password, (encoded) =>
      createVaultBindings().derive_key(encoded, JSON.stringify(metadata)),
    );
    return importAesKey(raw, ["encrypt", "decrypt"]);
  },

  async wrapKey(
    password: string,
    key: Uint8Array,
    options: PasswordWrapperOptions,
  ): Promise<RemoteVaultKeyEnvelope> {
    const envelope = await withPasswordBytes(password, (encoded) =>
      createVaultBindings().wrap_key(
        host,
        encoded,
        key,
        JSON.stringify(options.binding ?? null),
        JSON.stringify(options.kdfOverrides ?? {}),
      ),
    );
    return JSON.parse(envelope) as RemoteVaultKeyEnvelope;
  },

  unwrapKey(
    password: string,
    envelope: RemoteVaultKeyEnvelope,
    binding?: VaultKeyBinding,
  ): Promise<Uint8Array> {
    return withPasswordBytes(password, (encoded) =>
      createVaultBindings().unwrap_key(
        host,
        encoded,
        JSON.stringify(envelope),
        JSON.stringify(binding ?? null),
      ),
    );
  },

  receiverPublicKey(seed: Uint8Array): Uint8Array {
    return createVaultBindings().receiver_public_key(seed);
  },

  verificationCode(publicKey: Uint8Array, context: KeyTransferContext): Promise<string> {
    return createVaultBindings().verification_code(host, JSON.stringify(context), publicKey);
  },

  async sealTransfer(
    key: Uint8Array,
    publicKey: Uint8Array,
    context: KeyTransferContext,
  ): Promise<KeyTransferEnvelope> {
    const envelope = await createVaultBindings().seal_transfer(
      host,
      key,
      publicKey,
      JSON.stringify(context),
    );
    return JSON.parse(envelope) as KeyTransferEnvelope;
  },

  openTransfer(
    key: Uint8Array,
    context: KeyTransferContext,
    envelope: KeyTransferEnvelope,
  ): Promise<Uint8Array> {
    return createVaultBindings().open_transfer(
      host,
      key,
      JSON.stringify(context),
      JSON.stringify(envelope),
    );
  },
};
