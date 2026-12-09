import { expect, vi } from "vitest";
import { createTestContentRuntime } from "../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../test-support/fixtures/sync";
import { it as storeTest } from "../test-support/memory/store-test";
import { InMemoryVaultAdapter } from "../test-support/memory/in-memory-vault-adapter";
import { createDeferred } from "../test-support/clock/deferred";
import { replayJournal } from "../test-support/operations";
import { WriteRecovery } from "./journal";

storeTest("shares in-flight recovery and retries after failure or invalidation", async ({ store }) => {
  const recoverInterruptedWrites = vi.fn(async () => {}).mockRejectedValueOnce(new Error("interrupted"));
  const contentRuntime = createTestContentRuntime();
  const recovery = new WriteRecovery({
    contentRuntime, getRemoteVaultKey: () => TEST_VAULT_KEY,
    vaultAdapter: Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites }),
  });
  const recover = () => replayJournal(store, recovery.journal(store));
  try {
    await Promise.all([expect(recover()).rejects.toThrow("interrupted"), expect(recover()).rejects.toThrow("interrupted")]);
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(1);
    await recover();
    await recover();
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(2);
    recovery.invalidate(store);
    await recover();
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(3);
  } finally {
    await contentRuntime.dispose();
  }
});

storeTest("a late failure cannot invalidate a newer successful replay", async ({ store }) => {
  const started = createDeferred();
  const interrupted = createDeferred();
  const recoverInterruptedWrites = vi.fn(async () => {}).mockImplementationOnce(() => {
    started.resolve();
    return interrupted.promise;
  });
  const contentRuntime = createTestContentRuntime();
  const recovery = new WriteRecovery({
    contentRuntime, getRemoteVaultKey: () => TEST_VAULT_KEY,
    vaultAdapter: Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites }),
  });
  const recover = () => replayJournal(store, recovery.journal(store));
  try {
    const first = expect(recover()).rejects.toThrow("old replay");
    await started.promise;
    recovery.invalidate(store);
    await recover();
    interrupted.reject(new Error("old replay"));
    await first;
    await recover();
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(2);
  } finally {
    await contentRuntime.dispose();
  }
});
