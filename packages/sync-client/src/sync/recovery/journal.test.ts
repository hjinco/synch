import { expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { it as storeTest } from "../../test-support/memory/store-test";
import { InMemoryVaultAdapter } from "../../test-support/memory/in-memory-vault-adapter";
import { isInterruptedWrite } from "./files";
import { WriteRecovery } from "./journal";

it("distinguishes truncated writes and overwritten prefixes from independent edits", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const interrupted = (disk: string) => isInterruptedWrite(bytes(disk), bytes("abcd"), bytes("wxyz"));
  expect(interrupted("wx")).toBe(true);
  expect(interrupted("wxcd")).toBe(true);
  expect(interrupted("wxed")).toBe(false);
  expect(interrupted("wxyz")).toBe(false);
});

storeTest("shares in-flight recovery and retries after failure or invalidation", async ({ store }) => {
  const recoverInterruptedWrites = vi.fn(async () => {}).mockRejectedValueOnce(new Error("interrupted"));
  const contentRuntime = createTestContentRuntime();
  const recovery = new WriteRecovery({
    contentRuntime, getRemoteVaultKey: () => TEST_VAULT_KEY,
    vaultAdapter: Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites }),
  });
  try {
    const first = recovery.recover(store);
    expect(recovery.recover(store)).toBe(first);
    await expect(first).rejects.toThrow("interrupted");
    await recovery.recover(store);
    await recovery.recover(store);
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(2);
    recovery.invalidate(store);
    await recovery.recover(store);
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(3);
  } finally {
    await contentRuntime.dispose();
  }
});
