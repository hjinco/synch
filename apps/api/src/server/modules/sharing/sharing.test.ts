import { createClient } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { accountMigrations, createTestAccountDb } from "../../../../test/helpers/account-db";
import { createLibsqlDb } from "../../../deploy/runtimes/bun/app-db";
import { createSharingFeature } from "../../composition/sharing";
import * as s from "../../db/d1";
import { getSubscriptionPlanPolicy, organizationSharingPolicy } from "../subscription";
import { createVaultStore } from "../vault";
import { SharingAccess } from "./access/sync";
import { EmailInvitationSender } from "./invitations/email";
import { createSharingService, type SharingConfig } from "./service";
import { createSharingStore } from "./storage";

const transferEnvelope = {
  version: 2,
  algorithm: "x-wing-aes-256-gcm",
  ciphertext: "encrypted",
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});
async function setup(config: Partial<SharingConfig> = {}) {
  const db = await createTestAccountDb();
  const store = createSharingStore(db);
  for (const id of ["owner", "alice", "bob", "carol"])
    await db.insert(s.user).values({
      id,
      name: id,
      email: `${id}@example.com`,
      emailVerified: true,
    });
  await db
    .insert(s.organization)
    .values({ id: "org", name: "Team", slug: "team", createdAt: new Date() });
  await db.insert(s.member).values({
    id: "owner-membership",
    userId: "owner",
    organizationId: "org",
    role: "owner",
    createdAt: new Date(),
  });
  for (const id of ["vault-a", "vault-b"]) {
    await db.insert(s.vault).values({ id, organizationId: "org", name: id, activeKeyVersion: 1 });
    await db.insert(s.vaultMembership).values({
      vaultId: id,
      userId: "owner",
      isCreator: true,
      status: "active",
    });
  }
  let plan: "plus" | "free" = "plus";
  const policy = {
    readOrganizationPolicy: async () => getSubscriptionPlanPolicy(plan),
  };
  const service = createSharingService(
    store,
    policy,
    { refreshSharingAccess: async () => {} },
    { baseURL: "https://example.com", requireVerifiedEmail: true, ...config },
  );
  return {
    db,
    store,
    service,
    access: new SharingAccess(store, policy),
    setPlan: (p: typeof plan) => {
      plan = p;
    },
  };
}
const actor = (id: string) => ({ id, email: `${id}@example.com` });
const wrapper = (userId: string) => ({
  version: 2,
  keyVersion: 1,
  binding: { vaultId: "vault-a", userId },
  kdf: {
    name: "argon2id",
    memoryKiB: 65536,
    iterations: 3,
    parallelism: 1,
    salt: "MDEyMzQ1Njc4OWFiY2RlZg==",
  },
  wrap: {
    algorithm: "aes-256-gcm",
    nonce: "AAECAwQFBgcICQoL",
    ciphertext: "test",
  },
});

describe("organization vault sharing", () => {
  it("retains invitations when email fails and enforces the cooldown before retrying", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("mail unavailable"))
      .mockResolvedValue(undefined);
    const { service, store } = await setup({
      invitationEmail: new EmailInvitationSender({ send }, "Synch <hello@example.com>"),
    });
    const { invite, resend } = service;
    const invitation = await invite(actor("owner"), "org", {
      email: " Alice@Example.com ",
      role: "member",
    });
    expect(invitation.emailSent).toBe(false);
    expect(await store.invitation(invitation.id)).toMatchObject({
      email: "alice@example.com",
      status: "pending",
    });
    await expect(resend("owner", "org", invitation.id)).rejects.toMatchObject({
      code: "delivery_rate_limited",
    });
    expect(send).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 60_000);
    expect(await resend("owner", "org", invitation.id)).toEqual({ ...invitation, emailSent: true });
    expect(send).toHaveBeenLastCalledWith({
      from: "Synch <hello@example.com>",
      to: "alice@example.com",
      subject: "Invitation to a Synch organization",
      text: `Sign in with this email address to review your Synch invitation:\n\n${invitation.url}\n\nYour vault password and encryption keys are never included in invitations.`,
    });
  });

  it.each([
    { transport: false, from: undefined, sent: false },
    { transport: true, from: undefined, sent: false },
    { transport: false, from: "hello@example.com", sent: false },
    { transport: true, from: "", sent: false },
    { transport: true, from: "hello@example.com", sent: true },
  ])("wires invitation delivery for $transport / $from", async ({ transport, from, sent }) => {
    const { db } = await setup();
    const send = vi.fn(async () => {});
    const { service } = createSharingFeature(
      {
        db,
        policyReader: { readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus") },
        invalidator: { refreshSharingAccess: async () => {} },
      },
      {
        baseURL: "https://example.com",
        requireVerifiedEmail: true,
        email: transport ? { send } : undefined,
        emailFrom: from,
      },
    );
    const invitation = await service.invite(actor("owner"), "org", {
      email: "alice@example.com",
      role: "member",
    });
    expect(invitation.emailSent).toBe(sent);
    expect(send).toHaveBeenCalledTimes(sent ? 1 : 0);
    if (!sent) {
      expect((await service.resend("owner", "org", invitation.id)).emailSent).toBe(false);
    }
  });

  it("preserves invitation allowlists and recipient verification after service composition", async () => {
    const { service, db, store } = await setup({ allowedEmails: " Alice@Example.com , " });
    await expect(
      service.invite(actor("owner"), "org", { email: "bob@example.com", role: "member" }),
    ).rejects.toMatchObject({ code: "email_not_allowed" });
    expect(await store.invitations("org")).toEqual([]);
    const invitation = await service.invite(actor("owner"), "org", {
      email: "alice@example.com",
      role: "member",
    });
    await db.update(s.user).set({ emailVerified: false }).where(eq(s.user.id, "alice"));
    await expect(service.respond(actor("alice"), invitation.id, true)).rejects.toMatchObject({
      code: "verify_email",
    });
    expect(await store.membership("org", "alice")).toBeNull();
    await db.update(s.user).set({ emailVerified: true }).where(eq(s.user.id, "alice"));
    await service.respond(actor("alice"), invitation.id, true);
    expect(await store.membership("org", "alice")).toMatchObject({ role: "member" });
  });

  it.each(["admin", "member"] as const)(
    "gives %s every current and future vault while requiring key approval",
    async (role) => {
      const { service, store, db, access } = await setup();
      const invite = await service.invite(actor("owner"), "org", {
        email: actor("alice").email,
        role,
      });
      await service.resend("owner", "org", invite.id);
      expect((await service.invitation(actor("alice"), invite.id)).vaults).toHaveLength(2);
      await service.respond(actor("alice"), invite.id, true);
      const vaultStore = createVaultStore(db);
      const created = await vaultStore.createVaultForUser("owner", "org", "Later", {
        kind: "password",
        envelope: { ...wrapper("owner"), version: 1, binding: undefined },
      });
      const org = await service.organization("alice", "org");
      expect(org.vaults).toHaveLength(3);
      expect(
        org.vaults.every(
          (v) =>
            v.canManage === (role === "admin") &&
            v.status === "pending_key" &&
            !v.personal &&
            v.shared,
        ),
      ).toBe(true);
      expect((await vaultStore.listVaultsForUser("alice")).map((v) => v.id)).toContain(created.id);
      expect(await store.grant(created.id, "alice")).toBeNull();
      expect(
        (await service.organization("owner", "org")).vaults.every((v) =>
          v.members.some((m) => m.userId === "alice" && m.status === "pending_key"),
        ),
      ).toBe(true);
      await expect(access.require("alice", "vault-a")).rejects.toMatchObject({
        code: "vault_access_denied",
      });
      expect(await vaultStore.readVaultBootstrapForUser("alice", "vault-a")).toBeNull();
      const request = await service.startKeyRequest(
        "alice",
        "vault-a",
        "enrollment",
        "receiver-key",
      );
      await expect(
        service.completeKeyRequest("alice", "vault-a", request.id, wrapper("alice")),
      ).rejects.toMatchObject({ code: "request_changed" });
      await service.approveKeyRequest("owner", "vault-a", request.id, transferEnvelope);
      await service.completeKeyRequest("alice", "vault-a", request.id, wrapper("alice"));
      expect(await access.require("alice", "vault-a")).toBe(1);
      await expect(access.require("alice", created.id)).rejects.toMatchObject({
        code: "vault_access_denied",
      });
      expect(
        (await service.startKeyRequest("alice", created.id, "future-enrollment", "receiver-key"))
          .purpose,
      ).toBe("enrollment");
    },
  );

  it("preserves keys and pending enrollment across role changes while removing management authority", async () => {
    const { service, store, access, db } = await setup();
    const invite = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "admin",
    });
    await service.respond(actor("alice"), invite.id, true);
    const request = await service.startKeyRequest("alice", "vault-a", "alice-key", "receiver-key");
    await service.approveKeyRequest("owner", "vault-a", request.id, transferEnvelope);
    await service.completeKeyRequest("alice", "vault-a", request.id, wrapper("alice"));
    await service.startKeyRequest("alice", "vault-b", "pending-key", "receiver-key");
    const bob = await service.invite(actor("alice"), "org", {
      email: actor("bob").email,
      role: "member",
    });
    await service.respond(actor("bob"), bob.id, true);
    const bobRequest = await service.startKeyRequest("bob", "vault-a", "bob-key", "bob-key");
    await service.changeMember("owner", "org", "alice", "member");
    expect(await store.passwordWrapper("vault-a", "alice")).toEqual(wrapper("alice"));
    expect(await access.require("alice", "vault-a")).toBe(1);
    expect((await store.keyRequest("pending-key"))?.status).toBe("pending");
    expect((await service.organization("alice", "org")).vaults).toHaveLength(2);
    await expect(service.requireVault("alice", "vault-a", "manage")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      service.approveKeyRequest("alice", "vault-a", bobRequest.id, transferEnvelope),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      service.invite(actor("alice"), "org", { email: actor("carol").email, role: "member" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await createVaultStore(db).readVaultBootstrapForUser("alice", "vault-a")).not.toBeNull();
    await service.changeMember("owner", "org", "alice", "admin");
    expect(await access.require("alice", "vault-a")).toBe(1);
  });

  it("reserves three seats including the owner without requiring any vaults", async () => {
    const { service, store, db } = await setup();
    await db.delete(s.vault);
    const a = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.invite(actor("owner"), "org", { email: actor("bob").email, role: "member" });
    await expect(
      service.invite(actor("owner"), "org", { email: actor("carol").email, role: "member" }),
    ).rejects.toMatchObject({ code: "invitation_conflict" });
    await service.resend("owner", "org", a.id);
    await service.respond(actor("alice"), a.id, true);
    expect(await store.membership("org", "alice")).not.toBeNull();
    expect((await service.organization("alice", "org")).vaults).toEqual([]);
  });

  it("includes existing members with missing or revoked enrollment without reusing revoked keys", async () => {
    const { service, store, db, access } = await setup();
    await db.insert(s.member).values({
      id: "existing-member",
      organizationId: "org",
      userId: "alice",
      role: "member",
      createdAt: new Date(),
    });
    await db.insert(s.vaultMembership).values({
      vaultId: "vault-a",
      userId: "alice",
      status: "revoked",
      accessVersion: 4,
      revokedAt: new Date(),
    });
    await db.insert(s.vaultKeyWrapper).values({
      id: "old-key",
      vaultId: "vault-a",
      userId: "alice",
      keyVersion: 1,
      kind: "password",
      envelopeJson: wrapper("alice"),
      revokedAt: new Date(),
    });
    expect((await service.organization("alice", "org")).vaults.map((v) => v.status)).toEqual([
      "pending_key",
      "pending_key",
    ]);
    const request = await service.startKeyRequest("alice", "vault-a", "new-key", "receiver-key");
    expect(request.accessVersion).toBe(5);
    expect(await store.passwordWrapper("vault-a", "alice")).toBeNull();
    await expect(access.require("alice", "vault-a")).rejects.toMatchObject({
      code: "vault_access_denied",
    });
    await service.startKeyRequest("alice", "vault-b", "second-key", "receiver-key");
    await service.changeMember("owner", "org", "alice");
    expect((await store.keyRequest("new-key"))?.status).toBe("canceled");
    expect((await store.keyRequest("second-key"))?.status).toBe("canceled");
    await expect(
      service.startKeyRequest("alice", "vault-b", "after-removal", "receiver-key"),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
  it("rejects privilege escalation, wrong recipients, foreign vaults and expired invitations", async () => {
    const { service, db, store, setPlan } = await setup();
    await db.insert(s.member).values({
      id: "alice-org",
      organizationId: "org",
      userId: "alice",
      role: "admin",
      createdAt: new Date(),
    });
    await db.insert(s.vaultMembership).values({
      vaultId: "vault-a",
      userId: "alice",
      isCreator: false,
      status: "active",
    });
    await expect(
      service.invite(actor("alice"), "org", {
        email: actor("bob").email,
        role: "admin",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(service.changeMember("alice", "org", "owner")).rejects.toMatchObject({
      code: "owner_protected",
    });
    await db.insert(s.organization).values({
      id: "other-org",
      name: "Other",
      slug: "other",
      createdAt: new Date(),
    });
    await db.insert(s.member).values({
      id: "other-owner",
      organizationId: "other-org",
      userId: "owner",
      role: "owner",
      createdAt: new Date(),
    });
    await db.insert(s.vault).values({
      id: "foreign-vault",
      organizationId: "other-org",
      name: "Foreign",
      activeKeyVersion: 1,
    });
    await db.insert(s.vaultMembership).values({
      vaultId: "foreign-vault",
      userId: "owner",
      isCreator: true,
      status: "active",
    });
    await expect(
      service.startKeyRequest("alice", "foreign-vault", "foreign", "receiver-key"),
    ).rejects.toMatchObject({ code: "forbidden" });
    const invite = await service.invite(actor("owner"), "org", {
      email: actor("bob").email,
      role: "member",
    });
    await expect(service.respond(actor("carol"), invite.id, true)).rejects.toMatchObject({
      code: "forbidden",
    });
    setPlan("free");
    await expect(service.respond(actor("bob"), invite.id, true)).rejects.toMatchObject({
      code: "sharing_unavailable",
    });
    setPlan("plus");
    await db
      .update(s.invitation)
      .set({ expiresAt: new Date(0) })
      .where(eq(s.invitation.id, invite.id));
    await expect(service.respond(actor("bob"), invite.id, true)).rejects.toMatchObject({
      code: "invitation_unavailable",
    });
    expect(await store.membership("org", "bob")).toBeNull();
  });
  it("reserves seats and vault quota atomically under concurrent requests", async () => {
    const { service, db, store } = await setup();
    const invites = await Promise.allSettled(
      ["alice", "bob", "carol"].map((id) =>
        service.invite(actor("owner"), "org", {
          email: actor(id).email,
          role: "member",
        }),
      ),
    );
    expect(invites.filter((value) => value.status === "fulfilled")).toHaveLength(2);
    for (const result of invites)
      if (result.status === "fulfilled") {
        const invite = await store.invitation(result.value.id);
        const id = invite!.email.split("@")[0];
        await Promise.allSettled([
          service.respond(actor(id), invite!.id, true),
          service.respond(actor(id), invite!.id, true),
        ]);
      }
    expect(await store.members("org")).toHaveLength(3);
    const vaultStore = createVaultStore(db);
    const vaults = await Promise.allSettled(
      [0, 1, 2, 3].map((i) =>
        vaultStore.createVaultForUser(
          "owner",
          "org",
          `concurrent-${i}`,
          {
            kind: "password",
            envelope: { ...wrapper("owner"), version: 1, binding: undefined },
          },
          3,
        ),
      ),
    );
    expect(vaults.filter((value) => value.status === "fulfilled")).toHaveLength(1);
    expect(await vaultStore.countVaultsForOrganization("org")).toBe(3);
  });
  it("commits key completion and its refresh revision together before delivery", async () => {
    const { service, store, db } = await setup();
    const invite = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.respond(actor("alice"), invite.id, true);
    const request = await service.startKeyRequest("alice", "vault-a", "request", "receiver-key");
    const envelope = wrapper("alice");
    await service.approveKeyRequest("owner", "vault-a", request.id, transferEnvelope);

    const clock = vi.spyOn(Date, "now").mockReturnValue(request.expiresAt);
    expect(await store.completeKeyRequest(request, envelope)).toBeNull();
    expect(await store.refreshes()).toEqual([]);
    clock.mockRestore();

    await db.run(sql`CREATE TRIGGER fail_refresh BEFORE INSERT ON sharing_refresh
			BEGIN SELECT RAISE(ABORT, 'refresh write failed'); END`);
    await expect(store.completeKeyRequest(request, envelope)).rejects.toThrow(
      "refresh write failed",
    );
    expect((await store.keyRequest(request.id))?.status).toBe("approved");
    expect((await store.grant("vault-a", "alice"))?.status).toBe("pending_key");
    expect(await store.passwordWrapper("vault-a", "alice")).toBeNull();
    await db.run(sql`DROP TRIGGER fail_refresh`);

    await db
      .insert(s.sharingRefresh)
      .values({ vaultId: "vault-a", revision: "older", createdAt: 0 });
    expect(await store.completeKeyRequest(request, envelope)).toMatchObject([
      { vaultId: "vault-a" },
    ]);
    await store.finishRefresh("vault-a", "older");
    const pending = await store.refreshes();
    expect(pending).toMatchObject([{ vaultId: "vault-a" }]);
    expect(await store.completeKeyRequest(request, envelope)).toBeNull();
    await service.completeKeyRequest("alice", "vault-a", request.id, envelope);
    expect(await store.refreshes()).toEqual(pending);
    expect(await service.flushRefreshes()).toBe(true);
    expect(await store.refreshes()).toEqual([]);
  });

  it("invalidates stale recovery when the user changes their password and retains failed refresh delivery", async () => {
    const { service, store, db } = await setup();
    const invite = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.respond(actor("alice"), invite.id, true);
    const request = await service.startKeyRequest("alice", "vault-a", "request-1", "public-key");
    await service.approveKeyRequest("owner", "vault-a", request.id, transferEnvelope);
    await service.completeKeyRequest("alice", "vault-a", request.id, wrapper("alice"));
    const recovery = await service.startKeyRequest("alice", "vault-a", "recovery", "new-key");
    await service.approveKeyRequest("owner", "vault-a", recovery.id, transferEnvelope);
    const newWrapper = {
      ...wrapper("alice"),
      wrap: { ...wrapper("alice").wrap, ciphertext: "new-password-ciphertext" },
    };
    await createVaultStore(db).upsertPasswordWrapperForUser("alice", "vault-a", newWrapper);
    await expect(
      service.completeKeyRequest("alice", "vault-a", recovery.id, wrapper("alice")),
    ).rejects.toMatchObject({ code: "request_changed" });
    expect(await store.passwordWrapper("vault-a", "alice")).toEqual(newWrapper);
    const failing = createSharingService(
      store,
      { readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus") },
      {
        refreshSharingAccess: async () => {
          throw new Error("unavailable");
        },
      },
      { baseURL: "https://example.com", requireVerifiedEmail: true },
    );
    expect(await failing.changeMember("owner", "org", "alice")).toEqual({ pending: true });
    expect((await store.refreshes()).length).toBeGreaterThan(0);
    expect(await service.flushRefreshes()).toBe(true);
    expect(await store.refreshes()).toHaveLength(0);
  });

  it("enrolls, recovers without changing roles, and does not resurrect a revoked grant", async () => {
    const { service, store, access } = await setup();
    const a = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.respond(actor("alice"), a.id, true);
    const req = await service.startKeyRequest("alice", "vault-a", "request-1", "public-key");
    await service.approveKeyRequest("owner", "vault-a", req.id, transferEnvelope);
    await service.completeKeyRequest("alice", "vault-a", req.id, wrapper("alice"));
    expect(await access.require("alice", "vault-a")).toBe(1);
    const recovery = await service.startKeyRequest(
      "alice",
      "vault-a",
      "request-2",
      "new-public-key",
    );
    expect(recovery.purpose).toBe("recovery");
    await service.changeMember("owner", "org", "alice");
    await expect(
      service.completeKeyRequest("alice", "vault-a", recovery.id, wrapper("alice")),
    ).rejects.toMatchObject({ code: "forbidden" });
    await service.respond(actor("alice"), a.id, true);
    expect((await store.grant("vault-a", "alice"))?.status).toBe("revoked");
    await expect(access.require("alice", "vault-a")).rejects.toMatchObject({
      code: "vault_access_denied",
    });
    const reinvite = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.respond(actor("alice"), reinvite.id, true);
    const renewed = await service.startKeyRequest(
      "alice",
      "vault-a",
      "new-membership",
      "receiver-key",
    );
    await service.approveKeyRequest("owner", "vault-a", renewed.id, transferEnvelope);
    await service.completeKeyRequest("alice", "vault-a", renewed.id, wrapper("alice"));
    expect(await access.require("alice", "vault-a")).toBeGreaterThan(1);
  });
  it("suspends shared vaults when Plus expires, preserves access records and resumes only active members", async () => {
    const { service, access, setPlan } = await setup();
    const a = await service.invite(actor("owner"), "org", {
      email: actor("alice").email,
      role: "member",
    });
    await service.respond(actor("alice"), a.id, true);
    setPlan("free");
    await expect(access.require("owner", "vault-a")).rejects.toMatchObject({
      code: "sharing_suspended",
    });
    await expect(access.require("owner", "vault-b")).rejects.toMatchObject({
      code: "sharing_suspended",
    });
    expect(
      (await service.organization("alice", "org")).vaults.every((v) => v.status === "pending_key"),
    ).toBe(true);
    setPlan("plus");
    expect(await access.require("owner", "vault-a")).toBe(1);
  });

  it("keeps organization query count constant across vault counts without flushing refreshes or pruning", async () => {
    async function measureOrganizationQueries(vaultCount: number) {
      const client = createClient({ url: ":memory:" });
      onTestFinished(() => client.close());
      await migrate(drizzle(client), { migrationsFolder: accountMigrations });
      const statements: string[] = [];
      const originalExecute = client.execute.bind(client);
      const originalBatch = client.batch.bind(client);
      const trackedClient = Object.assign(client, {
        execute: ((stmt: string | { sql: string }, ...rest: unknown[]) => {
          statements.push(typeof stmt === "string" ? stmt : stmt.sql);
          return (originalExecute as (...args: unknown[]) => ReturnType<typeof client.execute>)(
            stmt,
            ...rest,
          );
        }) as typeof client.execute,
        batch: ((...args: Parameters<typeof client.batch>) => {
          statements.push("BATCH");
          return originalBatch(...args);
        }) as typeof client.batch,
      });
      const db = createLibsqlDb(trackedClient);
      const store = createSharingStore(db);
      const pruneSpy = vi.spyOn(store, "pruneExpiredRequests");
      const refreshSpy = vi.fn(async () => {});
      const service = createSharingService(
        store,
        { readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus") },
        { refreshSharingAccess: refreshSpy },
        { baseURL: "https://example.com", requireVerifiedEmail: true },
      );

      const memberIds = ["owner", "admin", "member-1", "member-2", "member-3"] as const;
      for (const id of memberIds) {
        await db.insert(s.user).values({
          id,
          name: id,
          email: `${id}@example.com`,
          emailVerified: true,
        });
      }
      await db.insert(s.organization).values([
        { id: "org", name: "Team", slug: "team", createdAt: new Date() },
        { id: "other-org", name: "Other", slug: "other", createdAt: new Date() },
      ]);
      for (const [index, id] of memberIds.entries()) {
        await db.insert(s.member).values({
          id: `membership-${id}`,
          organizationId: "org",
          userId: id,
          role: index === 0 ? "owner" : index === 1 ? "admin" : "member",
          createdAt: new Date(),
        });
      }
      for (let i = 0; i < vaultCount; i++) {
        const vaultId = `vault-${i}`;
        await db.insert(s.vault).values({
          id: vaultId,
          organizationId: "org",
          name: `Vault ${i}`,
          activeKeyVersion: 1,
          sharedAt: new Date(),
        });
        await db.insert(s.vaultMembership).values({
          vaultId,
          userId: "owner",
          isCreator: true,
          status: "active",
        });
        await db.insert(s.vaultMembership).values({
          vaultId,
          userId: "admin",
          isCreator: false,
          status: "active",
        });
        if (i % 2 === 0) {
          await db.insert(s.vaultMembership).values({
            vaultId,
            userId: "member-1",
            isCreator: false,
            status: "active",
          });
        }
      }
      // Seed 10 queued sharing_refresh rows including another organization's vault.
      for (let i = 0; i < 10; i++) {
        const vaultId = i === 0 ? "foreign-vault" : `foreign-vault-${i}`;
        await db.insert(s.vault).values({
          id: vaultId,
          organizationId: "other-org",
          name: vaultId,
          activeKeyVersion: 1,
        });
        await db.insert(s.sharingRefresh).values({
          vaultId,
          revision: `rev-${i}`,
          createdAt: i,
        });
      }

      const runFor = async (actorId: string) => {
        statements.length = 0;
        const result = await service.organization(actorId, "org");
        return {
          result,
          queryCount: statements.length,
          writeCount: statements.filter((query) =>
            /^\s*(insert|update|delete|batch)\b/i.test(query),
          ).length,
        };
      };

      const ownerRun = await runFor("owner");
      const memberRun = await runFor("member-1");

      expect(ownerRun.result.vaults).toHaveLength(vaultCount);
      expect(memberRun.result.vaults).toHaveLength(vaultCount);
      expect(ownerRun.writeCount).toBe(0);
      expect(memberRun.writeCount).toBe(0);
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(pruneSpy).not.toHaveBeenCalled();
      expect(await store.refreshes()).toHaveLength(10);

      return {
        ownerQueries: ownerRun.queryCount,
        memberQueries: memberRun.queryCount,
      };
    }

    const v1 = await measureOrganizationQueries(1);
    const v10 = await measureOrganizationQueries(10);
    const v25 = await measureOrganizationQueries(25);

    expect(v1.ownerQueries).toBeLessThanOrEqual(7);
    expect(v10.ownerQueries).toBe(v1.ownerQueries);
    expect(v25.ownerQueries).toBe(v1.ownerQueries);
    expect(v1.memberQueries).toBeLessThanOrEqual(6);
    expect(v10.memberQueries).toBe(v1.memberQueries);
    expect(v25.memberQueries).toBe(v1.memberQueries);
  });

  it("returns exact organization payloads and enforces authorization for owner, admin, member, and non-member", async () => {
    const { service, store, db } = await setup({ billingBaseURL: "https://billing.example.com" });
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date("2026-01-08T00:00:00.000Z");
    const sharedAt = new Date("2026-01-02T00:00:00.000Z");

    await db.insert(s.member).values([
      { id: "alice-membership", organizationId: "org", userId: "alice", role: "admin", createdAt },
      { id: "bob-membership", organizationId: "org", userId: "bob", role: "member", createdAt },
    ]);
    await db.update(s.vault).set({ sharedAt }).where(eq(s.vault.id, "vault-b"));
    // Soft-deleted vault and foreign-organization vault must not appear.
    await db.insert(s.vault).values({
      id: "deleted-vault",
      organizationId: "org",
      name: "Deleted",
      activeKeyVersion: 1,
      deletedAt: new Date("2026-01-03T00:00:00.000Z"),
    });
    await db.insert(s.vaultMembership).values({
      vaultId: "deleted-vault",
      userId: "owner",
      isCreator: true,
      status: "active",
    });
    await db.insert(s.organization).values({
      id: "other-org",
      name: "Other",
      slug: "other",
      createdAt,
    });
    await db.insert(s.vault).values({
      id: "foreign-vault",
      organizationId: "other-org",
      name: "Foreign",
      activeKeyVersion: 1,
    });
    await db.insert(s.vaultMembership).values({
      vaultId: "foreign-vault",
      userId: "owner",
      isCreator: true,
      status: "active",
    });

    // Alice (admin): active non-creator on vault-a, missing membership on vault-b.
    await db.insert(s.vaultMembership).values({
      vaultId: "vault-a",
      userId: "alice",
      isCreator: false,
      status: "active",
    });
    // Bob (member): revoked on vault-a, missing membership on vault-b.
    await db.insert(s.vaultMembership).values({
      vaultId: "vault-a",
      userId: "bob",
      isCreator: false,
      status: "revoked",
      revokedAt: createdAt,
    });
    const pendingInvite = {
      id: "inv-1",
      organizationId: "org",
      email: "carol@example.com",
      role: "member",
      status: "pending",
      expiresAt,
      createdAt,
      inviterId: "owner",
    };
    await db.insert(s.invitation).values(pendingInvite);

    // Unauthorized caller receives 403 before querying organization data.
    const orgSpy = vi.spyOn(store, "organization");
    const grantsSpy = vi.spyOn(store, "organizationGrants");
    await expect(service.organization("carol", "org")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    expect(orgSpy).not.toHaveBeenCalled();
    expect(grantsSpy).not.toHaveBeenCalled();

    const plan = getSubscriptionPlanPolicy("plus");
    const sharing = organizationSharingPolicy(plan.id);
    const allMembers = [
      { id: "owner", name: "owner", email: "owner@example.com", role: "owner" },
      { id: "alice", name: "alice", email: "alice@example.com", role: "admin" },
      { id: "bob", name: "bob", email: "bob@example.com", role: "member" },
    ];
    const vaultAMembers = [
      {
        userId: "owner",
        name: "owner",
        email: "owner@example.com",
        canManage: true,
        status: "active",
      },
      {
        userId: "alice",
        name: "alice",
        email: "alice@example.com",
        canManage: true,
        status: "active",
      },
      {
        userId: "bob",
        name: "bob",
        email: "bob@example.com",
        canManage: false,
        status: "pending_key",
      },
    ];
    const vaultBMembers = [
      {
        userId: "owner",
        name: "owner",
        email: "owner@example.com",
        canManage: true,
        status: "active",
      },
      {
        userId: "alice",
        name: "alice",
        email: "alice@example.com",
        canManage: true,
        status: "pending_key",
      },
      {
        userId: "bob",
        name: "bob",
        email: "bob@example.com",
        canManage: false,
        status: "pending_key",
      },
    ];

    expect(await service.organization("owner", "org")).toEqual({
      id: "org",
      billingUrl: "https://billing.example.com/billing?organizationId=org",
      name: "Team",
      role: "owner",
      plan,
      sharing,
      members: allMembers,
      vaults: [
        {
          id: "vault-a",
          name: "vault-a",
          shared: false,
          personal: true,
          canManage: true,
          status: "active",
          members: vaultAMembers,
        },
        {
          id: "vault-b",
          name: "vault-b",
          shared: true,
          personal: true,
          canManage: true,
          status: "active",
          members: vaultBMembers,
        },
      ],
      invitations: [pendingInvite],
    });
    expect(grantsSpy).toHaveBeenLastCalledWith("org", undefined);

    expect(await service.organization("alice", "org")).toEqual({
      id: "org",
      billingUrl: "https://billing.example.com/billing?organizationId=org",
      name: "Team",
      role: "admin",
      plan,
      sharing,
      members: allMembers,
      vaults: [
        {
          id: "vault-a",
          name: "vault-a",
          shared: false,
          personal: false,
          canManage: true,
          status: "active",
          members: vaultAMembers,
        },
        {
          id: "vault-b",
          name: "vault-b",
          shared: true,
          personal: false,
          canManage: true,
          status: "pending_key",
          members: vaultBMembers,
        },
      ],
      invitations: [pendingInvite],
    });
    expect(grantsSpy).toHaveBeenLastCalledWith("org", undefined);

    expect(await service.organization("bob", "org")).toEqual({
      id: "org",
      billingUrl: "https://billing.example.com/billing?organizationId=org",
      name: "Team",
      role: "member",
      plan,
      sharing,
      members: [{ id: "bob", name: "bob", email: "bob@example.com", role: "member" }],
      vaults: [
        {
          id: "vault-a",
          name: "vault-a",
          shared: false,
          personal: false,
          canManage: false,
          status: "pending_key",
          members: [],
        },
        {
          id: "vault-b",
          name: "vault-b",
          shared: true,
          personal: false,
          canManage: false,
          status: "pending_key",
          members: [],
        },
      ],
      invitations: [],
    });
    expect(grantsSpy).toHaveBeenLastCalledWith("org", "bob");
  });

  it("returns billingUrl alongside plan limits in listOrganizations only when billingBaseURL is configured", async () => {
    const managed = await setup({ billingBaseURL: "https://synch.run" });
    const managedOrgs = await managed.service.listOrganizations("owner");
    expect(managedOrgs).toHaveLength(1);
    expect(managedOrgs[0].billingUrl).toBe("https://synch.run/billing?organizationId=org");
    expect(managedOrgs[0].plan.limits.syncedVaults).toBe(3);

    const selfHosted = await setup({ billingBaseURL: undefined });
    const selfHostedOrgs = await selfHosted.service.listOrganizations("owner");
    expect(selfHostedOrgs).toHaveLength(1);
    expect(selfHostedOrgs[0].billingUrl).toBeNull();
  });

  it("includes sharing policy and billingUrl in listOrganizations summary", async () => {
    const { service, setPlan } = await setup({ billingBaseURL: "https://synch.run" });
    const [plusOrg] = await service.listOrganizations("owner");
    expect(plusOrg.sharing).toMatchObject({ enabled: true });
    expect(plusOrg.billingUrl).toBe("https://synch.run/billing?organizationId=org");

    setPlan("free");
    const [freeOrg] = await service.listOrganizations("owner");
    expect(freeOrg.sharing).toMatchObject({ enabled: false });
    expect(freeOrg.billingUrl).toBe("https://synch.run/billing?organizationId=org");
  });
});
