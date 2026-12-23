import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { accountMigrations } from "../../../../../test/helpers/account-db";
import { createLibsqlDb } from "../../../../deploy/runtimes/bun/app-db";
import * as s from "../../../db/d1";
import type { SyncPauseState } from "../../../engine";
import { createSharingStore, SharingAccess } from "../../sharing";
import { DrizzleSubscriptionPolicyDataReader, SubscriptionService } from "../../subscription";
import { createVaultStore } from "../../vault";
import { CoordinatorClient } from "../coordinator-client";
import { JoseSyncTokenCodec } from "./codec";
import { IssueSyncTokenService } from "./service";

const PLUS_PRODUCT_ID = "plus-monthly-product";
const TOKEN_SECRET = "test-sync-token-secret-that-is-long-enough-for-hs256";
const VAULT_ID = "11111111-1111-4111-8111-111111111111";
const LOCAL_VAULT_ID = "22222222-2222-4222-8222-222222222222";

type SetupOptions = {
  shared?: boolean;
  plusPlan?: boolean;
  membershipStatus?: string;
  orgMember?: boolean;
  deleted?: boolean;
  accessVersion?: number;
  initialPause?: SyncPauseState | null;
  pauseAfterResume?: SyncPauseState | null;
};

async function setup(options: SetupOptions = {}) {
  const {
    shared = false,
    plusPlan = true,
    membershipStatus = "active",
    orgMember = true,
    deleted = false,
    accessVersion = 4,
    initialPause = null,
    pauseAfterResume = null,
  } = options;

  const client = createClient({ url: ":memory:" });
  onTestFinished(() => client.close());
  await migrate(drizzle(client), { migrationsFolder: accountMigrations });
  const db = createLibsqlDb(client);

  await db.insert(s.user).values({
    id: "user-1",
    name: "Ada",
    email: "ada@example.com",
    emailVerified: true,
  });
  await db.insert(s.organization).values({
    id: "org-1",
    name: "Team",
    slug: "team",
    createdAt: new Date(0),
  });
  if (orgMember) {
    await db.insert(s.member).values({
      id: "member-1",
      userId: "user-1",
      organizationId: "org-1",
      role: "owner",
      createdAt: new Date(0),
    });
  }
  await db.insert(s.vault).values({
    id: VAULT_ID,
    organizationId: "org-1",
    name: "Vault",
    sharedAt: shared ? new Date(1_700_000_000_000) : null,
    activeKeyVersion: 1,
    deletedAt: deleted ? new Date(1_700_000_000_000) : null,
  });
  await db.insert(s.vaultMembership).values({
    vaultId: VAULT_ID,
    userId: "user-1",
    isCreator: true,
    status: membershipStatus,
    accessVersion,
  });
  if (plusPlan) {
    await db.insert(s.polarSubscription).values({
      id: "sub-1",
      organizationId: "org-1",
      polarCustomerId: "polar-cust-1",
      polarSubscriptionId: "polar-sub-1",
      productId: PLUS_PRODUCT_ID,
      status: "active",
      periodEnd: new Date(Date.now() + 86_400_000),
    });
  }

  const executeSpy = vi.spyOn(client, "execute");
  const batchSpy = vi.spyOn(client, "batch");
  const dbBatchSpy = vi.spyOn(db, "batch");

  let currentPause = initialPause;
  const coordinatorRpcPaths: string[] = [];
  const coordinator = new CoordinatorClient({
    getByName: () => ({
      fetch: async (request: Request) => {
        const url = new URL(request.url);
        coordinatorRpcPaths.push(url.pathname);
        if (url.pathname.endsWith("/sync-state")) {
          return Response.json({ syncPause: currentPause });
        }
        if (url.pathname.endsWith("/sync-resume-client")) {
          currentPause = pauseAfterResume;
          return Response.json({ syncPause: currentPause });
        }
        return new Response("not found", { status: 404 });
      },
    }),
  });

  const vaultStore = createVaultStore(db);
  const sharingStore = createSharingStore(db);
  const policyReader = new SubscriptionService({
    dataReader: new DrizzleSubscriptionPolicyDataReader(db),
    productIdsByPlanId: {
      plus: { monthly: PLUS_PRODUCT_ID, annual: "plus-annual-product" },
    },
  });
  const sharingAccess = new SharingAccess(sharingStore, policyReader);
  const codec = new JoseSyncTokenCodec(TOKEN_SECRET);
  const issuer = new IssueSyncTokenService({
    vault: {
      getAccessibleVault: (userId, vaultId) =>
        vaultStore.readAccessibleVaultForUser(userId, vaultId),
    },
    signer: codec,
    pause: coordinator,
    readAccess: (userId, vaultId, vault) => sharingAccess.require(userId, vaultId, vault),
  });

  const issue = (resumeSync?: boolean) =>
    issuer.issueSyncToken({
      sessionId: "sid-1",
      sessionExpiresAt: Date.now() + 86_400_000,
      userId: "user-1",
      vaultId: VAULT_ID,
      localVaultId: LOCAL_VAULT_ID,
      displayName: "Ada",
      ...(resumeSync ? { resumeSync: true } : {}),
    });

  const counts = () => ({
    selectRoundTrips: executeSpy.mock.calls.length,
    batchRoundTrips: batchSpy.mock.calls.length,
    dbBatchCalls: dbBatchSpy.mock.calls.length,
    totalDbRoundTrips: executeSpy.mock.calls.length + batchSpy.mock.calls.length,
    coordinatorRpcPaths: [...coordinatorRpcPaths],
    coordinatorRpcCount: coordinatorRpcPaths.length,
  });

  return { issue, counts, codec };
}

describe("POST /v1/sync/token D1 and coordinator round-trips", () => {
  it("issues a token for an unshared vault", async () => {
    const { issue, counts, codec } = await setup({ shared: false, accessVersion: 7 });
    const result = await issue();
    const claims = await codec.verifySyncToken(result.token);
    expect(claims.accessVersion).toBe(7);
    expect(counts()).toMatchObject({
      selectRoundTrips: 1,
      batchRoundTrips: 0,
      totalDbRoundTrips: 1,
      coordinatorRpcCount: 1,
    });
  });

  it("issues a token for a shared vault with Sync Plus", async () => {
    const { issue, counts, codec } = await setup({
      shared: true,
      plusPlan: true,
      accessVersion: 5,
    });
    const result = await issue();
    const claims = await codec.verifySyncToken(result.token);
    expect(claims.accessVersion).toBe(5);
    expect(counts()).toMatchObject({
      selectRoundTrips: 1,
      batchRoundTrips: 1,
      dbBatchCalls: 1,
      totalDbRoundTrips: 2,
      coordinatorRpcCount: 1,
    });
  });

  it("clears a client-resumable pause with one sync-state and one sync-resume-client RPC", async () => {
    const { issue, counts } = await setup({
      shared: false,
      initialPause: { pausedAt: 1, reason: "manual: pause" },
      pauseAfterResume: null,
    });
    const result = await issue(true);
    expect(result.token).toBeTruthy();
    expect(counts()).toMatchObject({
      totalDbRoundTrips: 1,
      coordinatorRpcCount: 2,
      coordinatorRpcPaths: [
        `/internal/v1/vaults/${VAULT_ID}/sync-state`,
        `/internal/v1/vaults/${VAULT_ID}/sync-resume-client`,
      ],
    });
  });

  it("throws sync_paused without a second sync-state RPC when resume leaves vault paused", async () => {
    const { issue, counts } = await setup({
      shared: false,
      initialPause: { pausedAt: 1, reason: "repair" },
      pauseAfterResume: { pausedAt: 1, reason: "repair" },
    });
    await expect(issue(true)).rejects.toMatchObject({ code: "sync_paused" });
    expect(counts()).toMatchObject({
      totalDbRoundTrips: 1,
      coordinatorRpcCount: 2,
      coordinatorRpcPaths: [
        `/internal/v1/vaults/${VAULT_ID}/sync-state`,
        `/internal/v1/vaults/${VAULT_ID}/sync-resume-client`,
      ],
    });
  });

  it.each([
    ["revoked membership", { membershipStatus: "revoked" }],
    ["pending_key grant", { membershipStatus: "pending_key" }],
    ["removed organization membership", { orgMember: false }],
    ["deleted vault", { deleted: true }],
  ] as const)("rejects %s before invoking any coordinator RPC", async (_label, opts) => {
    const { issue, counts } = await setup(opts);
    await expect(issue(true)).rejects.toMatchObject({ code: "vault_access_denied" });
    expect(counts()).toMatchObject({
      totalDbRoundTrips: 1,
      coordinatorRpcCount: 0,
    });
  });

  it("rejects a suspended shared vault before invoking any coordinator RPC", async () => {
    const { issue, counts } = await setup({ shared: true, plusPlan: false });
    await expect(issue(true)).rejects.toMatchObject({
      status: 403,
      code: "sharing_suspended",
    });
    expect(counts()).toMatchObject({
      selectRoundTrips: 1,
      batchRoundTrips: 1,
      totalDbRoundTrips: 2,
      coordinatorRpcCount: 0,
    });
  });
});
