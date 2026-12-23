import { expect, it, vi } from "vitest";
import { createLifecycle } from "./lifecycle";

const limits = { storageLimitBytes: 100, versionHistoryRetentionDays: 7 };

function fixture() {
  return {
    state: {
      vaultStateExistsFor: vi.fn((id: string) => id === "existing"),
      ensureVaultState: vi.fn(),
    },
    initialLimits: { readInitialVaultLimits: vi.fn(async () => limits) },
    configuredLimits: limits,
    refreshStoredVaultPolicy: vi.fn(async () => ({ applied: true })),
    sockets: { closeAllSockets: vi.fn() },
    deleteObjects: vi.fn(async (_id: string) => {}),
    purgeState: vi.fn(async () => {}),
  };
}

it("only refreshes configured limits for the expected stored vault", async () => {
  const deps = fixture();
  const lifecycle = createLifecycle(deps);
  await lifecycle.prepareStoredVault("different");
  expect(deps.refreshStoredVaultPolicy).not.toHaveBeenCalled();
  await lifecycle.prepareStoredVault("existing");
  expect(deps.refreshStoredVaultPolicy).toHaveBeenCalledWith(limits);
  expect(deps.initialLimits.readInitialVaultLimits).not.toHaveBeenCalled();
});

it("only loads initial limits when opening an uninitialized vault", async () => {
  const deps = fixture();
  const lifecycle = createLifecycle(deps);
  await lifecycle.ensureVaultState("existing");
  await lifecycle.ensureVaultState("new");
  expect(deps.initialLimits.readInitialVaultLimits).toHaveBeenCalledExactlyOnceWith("new");
  expect(deps.state.ensureVaultState).toHaveBeenCalledExactlyOnceWith("new", limits);
});

it("stops scheduling before closing sockets and retains local state until object deletion succeeds", async () => {
  const deps = fixture();
  const lifecycle = createLifecycle(deps);
  deps.sockets.closeAllSockets.mockImplementation(() => {
    expect(lifecycle.isPurged()).toBe(true);
  });
  deps.deleteObjects.mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(lifecycle.purge("existing")).rejects.toThrow("storage unavailable");
  expect(deps.sockets.closeAllSockets).toHaveBeenCalledWith(4403, "vault deleted");
  expect(deps.purgeState).not.toHaveBeenCalled();
  await lifecycle.purge("existing");
  expect(deps.deleteObjects).toHaveBeenCalledTimes(2);
  expect(deps.purgeState).toHaveBeenCalledOnce();
});
