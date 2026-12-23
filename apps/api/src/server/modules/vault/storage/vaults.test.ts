import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createTestAccountDb } from "../../../../../test/helpers/account-db";
import * as s from "../../../db/d1";
import { VaultSyncStatusRepository } from "../../sync/status-repository";
import { registerVaultRoutes } from "../routes";
import type { VaultService } from "../service";
import { createVaultQueries } from "./vaults";

describe("vault storage usage listing", () => {
  it("returns storageUsedBytes and storageLimitBytes from vault_sync_status and defaults to zero when absent", async () => {
    const db = await createTestAccountDb();
    await db.insert(s.user).values({
      id: "owner",
      name: "Owner",
      email: "owner@example.com",
      emailVerified: true,
    });
    await db.insert(s.organization).values({
      id: "org-1",
      name: "Personal",
      slug: "personal",
      createdAt: new Date(),
    });
    await db.insert(s.member).values({
      id: "m-1",
      userId: "owner",
      organizationId: "org-1",
      role: "owner",
      createdAt: new Date(),
    });
    await db.insert(s.vault).values([
      {
        id: "vault-synced",
        organizationId: "org-1",
        name: "Synced Vault",
        activeKeyVersion: 1,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "vault-fresh",
        organizationId: "org-1",
        name: "Fresh Vault",
        activeKeyVersion: 1,
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    ]);

    const statusRepo = new VaultSyncStatusRepository(db);
    await statusRepo.upsert(
      {
        vaultId: "vault-synced",
        healthStatus: "ok",
        healthReasons: [],
        currentCursor: 10,
        entryCount: 42,
        liveBlobCount: 12,
        stagedBlobCount: 0,
        pendingDeleteBlobCount: 0,
        collectiblePendingDeleteBlobCount: 0,
        storageUsedBytes: 142_000_000,
        storageLimitBytes: 1_000_000_000,
        activeLocalVaultCount: 1,
        websocketCount: 1,
        oldestStagedBlobAgeMs: null,
        oldestPendingDeleteAgeMs: null,
        lastCommitAt: 1_700_000_000_000,
        lastGcAt: null,
      },
      1_700_000_000_000,
    );

    const queries = createVaultQueries(db);
    const listed = await queries.listVaultsForUser("owner", { organizationId: "org-1" });
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({
      id: "vault-synced",
      storageUsedBytes: 142_000_000,
      storageLimitBytes: 1_000_000_000,
    });
    expect(listed[1]).toMatchObject({
      id: "vault-fresh",
      storageUsedBytes: 0,
      storageLimitBytes: 0,
    });

    const app = new Hono();
    registerVaultRoutes(app, {
      vaultService: {
        listVaults: queries.listVaultsForUser.bind(queries),
      } as unknown as VaultService,
      sessionReader: {
        readSession: async () => ({
          user: { id: "owner", email: "owner@example.com", name: "Owner", emailVerified: true },
          session: { id: "sess-1", userId: "owner" },
        }),
      } as never,
      requireTrustedWriteOrigin: async (_c, next) => {
        await next();
      },
    });

    const response = await app.request("/v1/vaults?organizationId=org-1");
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      vaults: Array<{ id: string; storageUsedBytes: number; storageLimitBytes: number }>;
    };
    expect(payload.vaults).toEqual([
      expect.objectContaining({
        id: "vault-synced",
        storageUsedBytes: 142_000_000,
        storageLimitBytes: 1_000_000_000,
      }),
      expect.objectContaining({
        id: "vault-fresh",
        storageUsedBytes: 0,
        storageLimitBytes: 0,
      }),
    ]);
  });
});
