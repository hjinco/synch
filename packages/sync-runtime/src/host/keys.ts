import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";

// Each operation captures one key on first use. Rust owns each shared handle.
export function operationKeys(read: () => Uint8Array) {
  let keys: SyncCryptoContext | undefined;
  const context = () => keys ??= createSyncCryptoContext(read());
  return { context, cipher: () => context().share(), dispose: () => keys?.dispose() };
}
