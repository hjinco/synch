import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestAccountDb } from "../../../../test/helpers/account-db";
import { runSharingMaintenance } from "../../composition/sharing";
import * as s from "../../db/d1";
import { getSubscriptionPlanPolicy } from "../subscription";
import {
  DEFAULT_REFRESH_CONCURRENCY,
  deliverSharingRefreshes,
  drainSharingRefreshes,
} from "./access/refresh";
import { createSharingService } from "./service";
import { createSharingStore } from "./storage";
import type { RefreshTask, SharingStore } from "./storage/contracts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const transferEnvelope = {
  version: 2,
  algorithm: "x-wing-aes-256-gcm",
  ciphertext: "encrypted",
} as const;

const wrapper = (vaultId: string, userId: string) => ({
  version: 2 as const,
  keyVersion: 1,
  binding: { vaultId, userId },
  kdf: {
    name: "argon2id" as const,
    memoryKiB: 65536,
    iterations: 3,
    parallelism: 1,
    salt: "MDEyMzQ1Njc4OWFiY2RlZg==",
  },
  wrap: {
    algorithm: "aes-256-gcm" as const,
    nonce: "AAECAwQFBgcICQoL",
    ciphertext: "test",
  },
});

const actor = (id: string) => ({ id, email: `${id}@example.com` });

afterEach(() => {
  vi.restoreAllMocks();
});

function createBenchmarkHarness() {
  const orgAVaults = Array.from({ length: 25 }, (_, i) => `org-a-vault-${i}`);
  const orgBVaults = Array.from({ length: 25 }, (_, i) => `org-b-vault-${i}`);
  const vaultOrg = new Map<string, string>([
    ...orgAVaults.map((id) => [id, "org-a"] as const),
    ...orgBVaults.map((id) => [id, "org-b"] as const),
  ]);
  const queue = new Map<string, RefreshTask>(
    [...orgAVaults, ...orgBVaults].map((vaultId, i) => [
      vaultId,
      { vaultId, revision: `rev-${i}`, createdAt: i },
    ]),
  );

  let doCalls = 0;
  let deleteCalls = 0;
  let inFlightDo = 0;
  let maxInFlightDo = 0;

  const invalidator = {
    async refreshSharingAccess(_vaultId: string) {
      doCalls += 1;
      inFlightDo += 1;
      maxInFlightDo = Math.max(maxInFlightDo, inFlightDo);
      await sleep(10);
      inFlightDo -= 1;
    },
  };

  const envelope = wrapper("org-a-vault-0", "alice");

  const store = {
    membership: async (organizationId: string, userId: string) => ({
      organizationId,
      userId,
      role: userId === "owner" ? "owner" : "member",
    }),
    organization: async (organizationId: string) => ({
      id: organizationId,
      name: organizationId,
    }),
    members: async () => [
      { id: "owner", name: "Owner", email: "owner@example.com", role: "owner" },
      { id: "alice", name: "Alice", email: "alice@example.com", role: "member" },
    ],
    invitations: async () => [],
    vault: async (vaultId: string) => ({
      id: vaultId,
      organizationId: vaultOrg.get(vaultId) ?? "org-a",
      name: vaultId,
      activeKeyVersion: 1,
      sharedAt: new Date(),
    }),
    vaults: async (organizationId: string) =>
      (organizationId === "org-a" ? orgAVaults : orgBVaults).map((id) => ({
        id,
        organizationId,
        name: id,
        activeKeyVersion: 1,
        sharedAt: new Date(),
      })),
    grant: async (_vaultId: string, userId: string) => ({
      userId,
      isCreator: userId === "owner",
      status: "pending_key",
      accessVersion: 1,
    }),
    grants: async () => [],
    organizationGrants: async () => [],
    keyRequest: async (id: string) => ({
      id,
      vaultId: "org-a-vault-0",
      userId: "alice",
      purpose: "enrollment" as const,
      accessVersion: 1,
      publicKey: "pub",
      status: "approved" as const,
      envelopeJson: "{}",
      approvedBy: "owner",
      createdAt: 0,
      expiresAt: Date.now() + 60_000,
    }),
    completeKeyRequest: async (): Promise<RefreshTask[]> => {
      const task: RefreshTask = {
        vaultId: "org-a-vault-0",
        revision: "rev-complete",
        createdAt: Date.now(),
      };
      queue.set(task.vaultId, task);
      return [task];
    },
    removeOrganizationMember: async (organizationId: string) => {
      const ids = organizationId === "org-a" ? orgAVaults : orgBVaults;
      for (const vaultId of ids) {
        queue.set(vaultId, { vaultId, revision: `rev-remove-${vaultId}`, createdAt: Date.now() });
      }
    },
    audit: async () => {},
    pruneExpiredRequests: async () => {
      throw new Error("pruneExpiredRequests should not run on interactive paths");
    },
    refreshes: async (organizationId?: string) =>
      [...queue.values()]
        .filter((task) => !organizationId || vaultOrg.get(task.vaultId) === organizationId)
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, 100),
    deferRefreshes: async () => {},
    finishRefreshes: async (tasks: RefreshTask[]) => {
      if (tasks.length === 0) return;
      deleteCalls += 1;
      await sleep(5);
      for (const task of tasks) {
        const existing = queue.get(task.vaultId);
        if (existing && existing.revision === task.revision) queue.delete(task.vaultId);
      }
    },
  } as unknown as SharingStore;

  const policy = {
    readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus"),
  };

  const service = createSharingService(store, policy, invalidator, {
    baseURL: "https://example.com",
    requireVerifiedEmail: true,
  });

  return {
    service,
    envelope,
    queue,
    orgBVaults,
    metrics: () => ({ doCalls, deleteCalls, maxInFlightDo }),
  };
}

describe("sharing refresh delivery and scoping", () => {
  it("runs refreshSharingAccess with bounded concurrency and batches finishRefreshes for succeeded tasks only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tasks: RefreshTask[] = Array.from({ length: 20 }, (_, i) => ({
      vaultId: `vault-${i}`,
      revision: `rev-${i}`,
      createdAt: i,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const finishRefreshes = vi.fn(async (_succeeded: RefreshTask[]) => {});
    const invalidator = {
      refreshSharingAccess: vi.fn(async (vaultId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(5);
        inFlight -= 1;
        if (vaultId === "vault-3" || vaultId === "vault-17") {
          throw new Error("temporary failure");
        }
      }),
    };

    const complete = await deliverSharingRefreshes(tasks, { finishRefreshes }, invalidator, 6);

    expect(complete).toBe(false);
    expect(maxInFlight).toBe(6);
    expect(invalidator.refreshSharingAccess).toHaveBeenCalledTimes(20);
    expect(finishRefreshes).toHaveBeenCalledTimes(1);
    const finished = finishRefreshes.mock.calls[0][0];
    expect(finished).toHaveLength(18);
    expect(finished.map((t) => t.vaultId)).not.toContain("vault-3");
    expect(finished.map((t) => t.vaultId)).not.toContain("vault-17");
  });

  it("preserves a newer revision inserted while a Durable Object RPC is in flight", async () => {
    const db = await createTestAccountDb();
    const store = createSharingStore(db);
    await db
      .insert(s.user)
      .values({ id: "owner", name: "owner", email: "owner@example.com", emailVerified: true });
    await db
      .insert(s.organization)
      .values({ id: "org", name: "Org", slug: "org", createdAt: new Date() });
    await db.insert(s.vault).values([
      { id: "vault-1", organizationId: "org", name: "v1", activeKeyVersion: 1 },
      { id: "vault-2", organizationId: "org", name: "v2", activeKeyVersion: 1 },
    ]);
    await db.insert(s.sharingRefresh).values([
      { vaultId: "vault-1", revision: "rev-old", createdAt: 1 },
      { vaultId: "vault-2", revision: "rev-2", createdAt: 2 },
    ]);
    await db.insert(s.sharingRevocation).values({
      vaultId: "vault-1",
      userId: "removed-user",
      accessVersion: 2,
    });

    const tasks = await store.refreshes();
    const complete = await deliverSharingRefreshes(tasks, store, {
      async refreshSharingAccess(vaultId) {
        if (vaultId === "vault-1") {
          await db
            .update(s.sharingRefresh)
            .set({ revision: "rev-new", createdAt: 10 })
            .where(eq(s.sharingRefresh.vaultId, "vault-1"));
        }
      },
    });

    expect(complete).toBe(true);
    expect(await store.refreshes()).toEqual([
      { vaultId: "vault-1", revision: "rev-new", createdAt: 10 },
    ]);
    // Cascade safety: sharing_revocation for vault-1 survives because rev-new survived.
    expect(await store.accessVersions("vault-1")).toEqual([
      { userId: "removed-user", accessVersion: 2 },
    ]);
  });

  it("isolates interactive operations from pending sharing_refresh rows in another organization", async () => {
    const db = await createTestAccountDb();
    const store = createSharingStore(db);
    for (const id of ["owner-a", "owner-b", "alice"]) {
      await db.insert(s.user).values({
        id,
        name: id,
        email: `${id}@example.com`,
        emailVerified: true,
      });
    }
    await db.insert(s.organization).values([
      { id: "org-a", name: "Org A", slug: "org-a", createdAt: new Date() },
      { id: "org-b", name: "Org B", slug: "org-b", createdAt: new Date() },
    ]);
    await db.insert(s.member).values([
      {
        id: "m-a",
        organizationId: "org-a",
        userId: "owner-a",
        role: "owner",
        createdAt: new Date(),
      },
      {
        id: "m-b",
        organizationId: "org-b",
        userId: "owner-b",
        role: "owner",
        createdAt: new Date(),
      },
    ]);
    await db.insert(s.vault).values([
      { id: "vault-a1", organizationId: "org-a", name: "A1", activeKeyVersion: 1 },
      { id: "vault-b1", organizationId: "org-b", name: "B1", activeKeyVersion: 1 },
    ]);
    await db.insert(s.vaultMembership).values([
      { vaultId: "vault-a1", userId: "owner-a", isCreator: true, status: "active" },
      { vaultId: "vault-b1", userId: "owner-b", isCreator: true, status: "active" },
    ]);
    const orgBTask = { vaultId: "vault-b1", revision: "org-b-pending", createdAt: 1 };
    await db.insert(s.sharingRefresh).values(orgBTask);

    const refreshed: string[] = [];
    const service = createSharingService(
      store,
      { readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus") },
      {
        async refreshSharingAccess(vaultId) {
          refreshed.push(vaultId);
        },
      },
      { baseURL: "https://example.com", requireVerifiedEmail: true },
    );

    // 1. Organization read performs zero refreshes.
    await service.organization("owner-a", "org-a");
    expect(refreshed).toEqual([]);
    expect(await store.refreshes()).toEqual([orgBTask]);

    // 2. Invitation accept refreshes only org-a vaults.
    const invite = await service.invite(actor("owner-a"), "org-a", {
      email: actor("alice").email,
      role: "admin",
    });
    await service.respond(actor("alice"), invite.id, true);
    expect(refreshed).toEqual(["vault-a1"]);
    expect(await store.refreshes()).toEqual([orgBTask]);

    // 3. Key request completion refreshes only the completed vault.
    refreshed.length = 0;
    const req = await service.startKeyRequest("alice", "vault-a1", "req-1", "pub-key");
    await service.approveKeyRequest("owner-a", "vault-a1", req.id, transferEnvelope);
    await service.completeKeyRequest("alice", "vault-a1", req.id, wrapper("vault-a1", "alice"));
    expect(refreshed).toEqual(["vault-a1"]);
    expect(await store.refreshes()).toEqual([orgBTask]);

    // 4. Role update performs zero refreshes.
    refreshed.length = 0;
    expect(await service.changeMember("owner-a", "org-a", "alice", "member")).toEqual({
      pending: false,
    });
    expect(refreshed).toEqual([]);
    expect(await store.refreshes()).toEqual([orgBTask]);

    // 5. Member removal refreshes only org-a vaults and leaves org-b untouched.
    refreshed.length = 0;
    expect(await service.changeMember("owner-a", "org-a", "alice")).toEqual({ pending: false });
    expect(refreshed).toEqual(["vault-a1"]);
    expect(await store.refreshes()).toEqual([orgBTask]);

    // 6. Idempotent removal retry flushes only org-a and leaves org-b untouched.
    refreshed.length = 0;
    expect(await service.changeMember("owner-a", "org-a", "alice")).toEqual({ pending: false });
    expect(refreshed).toEqual([]);
    expect(await store.refreshes()).toEqual([orgBTask]);
  });

  it("drains a >100-row backlog across multiple batches in one maintenance tick and stops early on zero progress", async () => {
    const db = await createTestAccountDb();
    const store = createSharingStore(db);
    await db
      .insert(s.user)
      .values({ id: "owner", name: "owner", email: "owner@example.com", emailVerified: true });
    await db
      .insert(s.organization)
      .values({ id: "org", name: "Org", slug: "org", createdAt: new Date() });

    const vaults = Array.from({ length: 235 }, (_, i) => ({
      id: `vault-${String(i).padStart(3, "0")}`,
      organizationId: "org",
      name: `v-${i}`,
      activeKeyVersion: 1,
    }));
    await db.insert(s.vault).values(vaults);
    await db
      .insert(s.sharingRefresh)
      .values(vaults.map((v, i) => ({ vaultId: v.id, revision: `rev-${i}`, createdAt: i })));
    // Also insert an expired key request to verify maintenance prunes it.
    await db.insert(s.vaultKeyRequest).values({
      id: "expired-req",
      vaultId: vaults[0].id,
      userId: "owner",
      purpose: "enrollment",
      accessVersion: 1,
      publicKey: "pub",
      status: "pending",
      envelopeJson: null,
      approvedBy: null,
      createdAt: 0,
      expiresAt: 1,
    });

    const refreshed: string[] = [];
    await runSharingMaintenance(db, {
      async refreshSharingAccess(vaultId) {
        refreshed.push(vaultId);
      },
    });

    expect(refreshed).toHaveLength(235);
    expect(await store.refreshes()).toEqual([]);
    expect((await store.keyRequest("expired-req"))?.status).toBe("canceled");

    // Now queue 120 rows where every DO call fails: drainSharingRefreshes should stop after 1 batch.
    vi.spyOn(console, "error").mockImplementation(() => {});
    await db
      .insert(s.sharingRefresh)
      .values(
        vaults
          .slice(0, 120)
          .map((v, i) => ({ vaultId: v.id, revision: `fail-${i}`, createdAt: i })),
      );
    const failingInvalidator = {
      refreshSharingAccess: vi.fn(async () => {
        throw new Error("outage");
      }),
    };
    expect(await drainSharingRefreshes(store, failingInvalidator)).toBe(false);
    expect(failingInvalidator.refreshSharingAccess).toHaveBeenCalledTimes(100);
  });

  it("benchmark: scopes interactive flushes and parallelizes org member removal", async () => {
    // completeKeyRequest in Org A: 1 DO call, 1 D1 delete (~15 ms), Org B untouched
    const h1 = createBenchmarkHarness();
    const t1 = performance.now();
    await h1.service.completeKeyRequest("alice", "org-a-vault-0", "req-1", h1.envelope);
    const ms1 = performance.now() - t1;
    expect(h1.metrics().doCalls).toBe(1);
    expect(h1.metrics().deleteCalls).toBe(1);
    expect(h1.queue.size).toBe(49);
    expect(h1.orgBVaults.every((id) => h1.queue.has(id))).toBe(true);
    expect(ms1).toBeLessThan(150);

    // changeMember removal in Org A: 25 DO calls in 4 parallel waves (cap 8), 1 D1 delete (~45 ms), Org B untouched
    const h2 = createBenchmarkHarness();
    const t2 = performance.now();
    expect(await h2.service.changeMember("owner", "org-a", "alice")).toEqual({ pending: false });
    const ms2 = performance.now() - t2;
    expect(h2.metrics().doCalls).toBe(25);
    expect(h2.metrics().maxInFlightDo).toBe(DEFAULT_REFRESH_CONCURRENCY);
    expect(h2.metrics().deleteCalls).toBe(1);
    expect(h2.queue.size).toBe(25);
    expect(h2.orgBVaults.every((id) => h2.queue.has(id))).toBe(true);
    expect(ms2).toBeLessThan(200);

    // GET /v1/organizations/:orgId: 0 DO calls, 0 D1 deletes
    const h3 = createBenchmarkHarness();
    await h3.service.organization("owner", "org-a");
    expect(h3.metrics().doCalls).toBe(0);
    expect(h3.metrics().deleteCalls).toBe(0);
    expect(h3.queue.size).toBe(50);
  });
});
