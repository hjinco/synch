import { wasmRuntime } from "../wasm";
import type { SyncConnectionStore } from "./ports";

// Two callers opening the same store must see the first completed binding.
const opening = new WeakMap<SyncConnectionStore, Promise<string>>();

export async function getOrCreateStoredLocalVaultId(
  store: SyncConnectionStore,
  remoteVaultId: string,
): Promise<string> {
  const connect = () => wasmRuntime().connectVault(store, remoteVaultId);
  const previous = opening.get(store);
  const current = previous ? previous.then(connect, connect) : connect();
  opening.set(store, current);
  try {
    return await current;
  } finally {
    if (opening.get(store) === current) opening.delete(store);
  }
}
