import type { SyncEntryTransactions } from "../store/ports";
import type { SyncReconcileEntryUpdate } from "../store/records";
import { wasmRuntime } from "../wasm/runtime";

/** One atomic batch. Rust validates required bases and decides every record. */
export async function applyReconcileEntryUpdates(
  store: SyncEntryTransactions,
  updates: SyncReconcileEntryUpdate[],
): Promise<void> {
  if (!updates.length) return;
  const plan = new (wasmRuntime().ReconcilePlan)(updates);
  try {
    await store.transactEntries(plan.reads(), (entries, blobs) => plan.decide(entries, blobs));
  } finally {
    plan.free();
  }
}
