import { afterEach, describe, expect, it, vi } from "vitest";

import { createLimitControls } from "./limits";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
} from "../../../../../test/helpers/sqlite-coordinator";
import type { VaultStateLimits } from "../../domain/vault-health/state";

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

describe("refreshStoredVaultPolicy", () => {
  it("applies changed limits to the stored vault and tells clients", async () => {
    const { sqlite, service, socketGateway, healthService } = await setup();
    const limits = { ...sqlite.cursorStore.readVaultLimits(), versionHistoryRetentionDays: 90 };

    await expect(service.refreshStoredVaultPolicy(limits)).resolves.toEqual({ applied: true });

    expect(sqlite.cursorStore.readSessionState()?.versionHistoryRetentionDays).toBe(90);
    expect(socketGateway.broadcastPolicyUpdated).toHaveBeenCalledOnce();
    expect(healthService.scheduleSummaryFlush).toHaveBeenCalledOnce();
  });

  it("does nothing when the limits are unchanged", async () => {
    const { sqlite, service, socketGateway, healthService } = await setup();

    await expect(
      service.refreshStoredVaultPolicy(sqlite.cursorStore.readVaultLimits()),
    ).resolves.toEqual({ applied: false });

    expect(socketGateway.broadcastPolicyUpdated).not.toHaveBeenCalled();
    expect(healthService.scheduleSummaryFlush).not.toHaveBeenCalled();
  });

  it("does nothing for a purged vault", async () => {
    const { sqlite, service, socketGateway } = await setup();
    await sqlite.lifecycle.purgeVaultState();
    const limits: VaultStateLimits = {
      storageLimitBytes: 0,
      versionHistoryRetentionDays: 90,
    };

    await expect(service.refreshStoredVaultPolicy(limits)).resolves.toEqual({ applied: false });
    expect(socketGateway.broadcastPolicyUpdated).not.toHaveBeenCalled();
  });
});

async function setup() {
  const sqlite = await createSqliteCoordinator();
  const socketGateway = { broadcastPolicyUpdated: vi.fn(), closeAllSockets: vi.fn() };
  const healthService = { scheduleSummaryFlush: vi.fn(async () => {}) };
  const service = createLimitControls({
    state: sqlite.cursorStore,
    healthStore: sqlite.healthStore,
    sockets: socketGateway,
    scheduleSummaryFlush: healthService.scheduleSummaryFlush,
  });
  return { sqlite, service, socketGateway, healthService };
}
