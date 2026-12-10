import type { SyncEntryTables } from "@synch/sync-runtime/store";

type Transact = SyncEntryTables["transactEntries"];

/**
 * Fail the next `times` store transactions Rust runs for `op`, such as "markDirty".
 * Other transactions pass through. Wraps any earlier interception, so faults on
 * different operations compose.
 */
export function failEntryOp(
  store: SyncEntryTables,
  op: string,
  failure: Error | (() => never),
  times = 1,
): void {
  const next: Transact = store.transactEntries.bind(store);
  let remaining = times;
  store.transactEntries = async (reads, decide) => {
    if (reads.op !== op || remaining === 0) return await next(reads, decide);
    remaining -= 1;
    if (failure instanceof Error) throw failure;
    return failure();
  };
}
