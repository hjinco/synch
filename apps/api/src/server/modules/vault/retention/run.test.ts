import { describe, expect, it, vi } from "vitest";

import { getSubscriptionPlanPolicy } from "../../subscription/policy";
import { FREE_VAULT_INACTIVITY_DELETE_AFTER_MS } from "../policy";
import { RunVaultRetentionService } from "./run";
import type { InactiveVaultCandidate } from "./types";

const NOW = Date.UTC(2026, 7, 14, 12);

function candidate(overrides: Partial<InactiveVaultCandidate> = {}): InactiveVaultCandidate {
  return {
    vaultId: "vault-1",
    organizationId: "org-1",
    vaultName: "Work",
    ownerEmail: "owner@example.com",
    lastCommitAt: null,
    ...overrides,
  };
}

function setup(
  input: {
    plan?: "free" | "starter";
    candidates?: InactiveVaultCandidate[];
    claimed?: boolean;
  } = {},
) {
  const job = {
    vaultId: "vault-1",
    attempt: 1,
    availableAt: Date.now(),
    status: "running" as const,
    purgedAt: null,
    lastError: null,
    notice: null,
  };
  const store = {
    listInactiveVaultCandidates: vi.fn(async (_since: number, after: string | null) =>
      after ? [] : (input.candidates ?? [candidate()]),
    ),
    beginVaultDeletion: vi.fn(async () => ({
      job: input.claimed === false ? undefined : job,
      status: "running" as const,
    })),
  };
  const policyReader = {
    readOrganizationPolicy: vi.fn(async () => getSubscriptionPlanPolicy(input.plan ?? "free")),
  };
  const attempt = vi.fn(async () => "deleted" as const);
  const service = new RunVaultRetentionService(store, policyReader, { attempt });
  return { service, store, attempt };
}

describe("RunVaultRetentionService", () => {
  it("queues a purge carrying the notice before hard deletion", async () => {
    const { service, store, attempt } = setup({
      candidates: [candidate({ lastCommitAt: 1_000 })],
    });

    await service.run(NOW);

    expect(store.beginVaultDeletion).toHaveBeenCalledWith("vault-1", {
      vaultName: "Work",
      ownerEmail: "owner@example.com",
      lastCommitAt: 1_000,
    });
    expect(attempt).toHaveBeenCalledWith(expect.objectContaining({ vaultId: "vault-1" }));
  });

  it("uses the inactivity cutoff and leaves paid organizations alone", async () => {
    const { service, store, attempt } = setup({ plan: "starter" });

    await service.run(NOW);

    expect(store.listInactiveVaultCandidates).toHaveBeenCalledWith(
      NOW - FREE_VAULT_INACTIVITY_DELETE_AFTER_MS,
      null,
      expect.any(Number),
    );
    expect(store.beginVaultDeletion).not.toHaveBeenCalled();
    expect(attempt).not.toHaveBeenCalled();
  });

  it("preserves an existing deletion request", async () => {
    const { service, attempt } = setup({ claimed: false });
    await service.run(NOW);
    expect(attempt).not.toHaveBeenCalled();
  });
});
