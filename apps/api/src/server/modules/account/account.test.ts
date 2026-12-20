import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestAccountDb } from "../../../../test/helpers/account-db";
import { DEFAULT_VAULT_WRAPPER } from "../../../../test/helpers/api-client";
import { createAccountService } from "../../composition/account";
import * as s from "../../db/d1";
import { createSharingStore, flushSharingRefreshes } from "../sharing";
import { DrizzleBillingStore } from "../billing/managed";
import { RECENT_LOGIN_MS, subscriptionBlocksDeletion } from "./policy";
import { createAccountStore } from "./storage";

const identity = { userId: "me", sessionId: "current", email: "me@example.com" };

async function setup() {
  const db = await createTestAccountDb();
  const now = new Date();
  const expiresAt = new Date(Date.now() + 3600000);
  for (const id of ["me", "other"]) {
    await db.insert(s.user).values({ id, email: id + "@example.com", name: id });
    await db.insert(s.organization).values({ id, name: id, slug: id, createdAt: now });
    await db
      .insert(s.member)
      .values({ id, organizationId: id, userId: id, role: "owner", createdAt: now });
  }
  for (const id of ["current", "second"]) {
    await db.insert(s.session).values({ id, token: id, expiresAt, userId: "me", createdAt: now });
  }
  const invalidator = { refreshSharingAccess: vi.fn(async (_vaultId: string) => {}) };
  const service = createAccountService(db, invalidator);
  const billing = new DrizzleBillingStore(db);
  const addVault = (id: string, organizationId = "me") =>
    db.insert(s.vault).values({ id, name: id, organizationId, activeKeyVersion: 1 });
  const addMember = (userId: string, organizationId: string, role = "member") =>
    db
      .insert(s.member)
      .values({ id: userId + organizationId, userId, organizationId, role, createdAt: now });
  const remove = () => service.remove(identity, identity.email);
  return { db, service, remove, billing, invalidator, addVault, addMember };
}

afterEach(() => vi.restoreAllMocks());

describe("account deletion", () => {
  it("reports blocking vaults including incomplete purges and members in every owned organization", async () => {
    const { db, service, addVault, addMember, remove } = await setup();
    await db
      .insert(s.organization)
      .values({ id: "second", slug: "second", name: "Second", createdAt: new Date() });
    await addMember("me", "second", "owner");
    await addMember("other", "second", "admin");
    await addVault("mine");
    await addVault("purging", "second");
    await db.update(s.vault).set({ deletedAt: new Date() }).where(eq(s.vault.id, "purging"));
    await db
      .insert(s.vaultPurgeJob)
      .values({ vaultId: "purging", status: "failed", availableAt: 0 });
    expect(await service.status(identity)).toMatchObject({
      userId: identity.userId,
      canDelete: false,
      organizations: [
        { id: "me", vaultCount: 1, otherMemberCount: 0 },
        {
          id: "second",
          otherMemberCount: 1,
          vaultCount: 0,
          deletingVaultCount: 1,
          failedVaultCount: 1,
        },
      ],
    });
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await db.delete(s.vault).where(eq(s.vault.id, "mine"));
    await db.delete(s.member).where(eq(s.member.id, "othersecond"));
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await db.delete(s.vault);
    await remove();
    expect(await db.select({ id: s.organization.id }).from(s.organization)).toEqual([
      { id: "other" },
    ]);
  });

  it("requires the same fresh, live web session and exact email", async () => {
    const { db, service, remove } = await setup();
    await expect(service.remove(identity, "other@example.com")).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      service.remove({ ...identity, userId: "other" }, identity.email),
    ).rejects.toMatchObject({ status: 401 });
    await db.update(s.session).set({ createdAt: new Date(Date.now() - RECENT_LOGIN_MS) });
    expect(await service.status(identity)).toMatchObject({
      canDelete: false,
      requiresReauthentication: true,
    });
    await expect(remove()).rejects.toMatchObject({
      status: 401,
      code: "reauthentication_required",
    });
    await db.delete(s.session);
    await expect(remove()).rejects.toMatchObject({ status: 401 });
    expect(await db.select().from(s.user)).toHaveLength(2);
  });

  it.each(["vault", "member", "owner", "logout", "email"])(
    "refuses the entire batch if a concurrent %s changes eligibility",
    async (change) => {
      const { db, addVault, addMember } = await setup();
      await db
        .insert(s.organization)
        .values({ id: "empty", slug: "empty", name: "Empty", createdAt: new Date() });
      await addMember("me", "empty", "owner");
      await addMember("me", "other");
      const store = createAccountStore(db);
      const state = (await store.read(identity))!;
      if (change === "vault") await addVault("new");
      if (change === "member") await addMember("other", "me", "owner");
      if (change === "owner")
        await db.update(s.member).set({ role: "owner" }).where(eq(s.member.id, "meother"));
      if (change === "logout") await db.delete(s.session).where(eq(s.session.id, "current"));
      if (change === "email")
        await db.update(s.user).set({ email: "changed@example.com" }).where(eq(s.user.id, "me"));
      expect(await store.remove(identity, state.organizations)).toBeNull();
      expect(await db.select().from(s.user)).toHaveLength(2);
      expect(await db.select().from(s.organization)).toHaveLength(3);
      expect(await db.select().from(s.member).where(eq(s.member.userId, "me"))).toHaveLength(3);
    },
  );

  it("cleans up devices and sent invitations without losing other people's keys or vaults", async () => {
    const { db, remove, service, invalidator, addVault, addMember } = await setup();
    await addVault("shared", "other");
    await addMember("me", "other", "admin");
    await db.insert(s.vaultMembership).values([
      { userId: "me", vaultId: "shared", status: "active", accessVersion: 3, isCreator: true },
      { userId: "other", vaultId: "shared", status: "active" },
    ]);
    const wrappers = ["me", "other"].map((userId) => ({
      id: userId,
      userId,
      vaultId: "shared",
      keyVersion: 1,
      kind: "password",
      envelopeJson: {
        ...DEFAULT_VAULT_WRAPPER.envelope,
        version: 2,
        binding: { userId, vaultId: "shared" },
      },
    }));
    await db.insert(s.vaultKeyWrapper).values(wrappers);
    await db.insert(s.vaultKeyRequest).values({
      id: "request",
      userId: "other",
      vaultId: "shared",
      purpose: "setup",
      accessVersion: 1,
      publicKey: "public",
      status: "completed",
      approvedBy: "me",
      createdAt: 1,
      expiresAt: 2,
    });
    const expiresAt = new Date(Date.now() + 50000);
    await db.insert(s.invitation).values({
      id: "sent",
      organizationId: "other",
      email: "anyone@example.com",
      inviterId: "me",
      expiresAt,
    });
    await db.insert(s.deviceCode).values({
      id: "device",
      deviceCode: "d",
      userCode: "u",
      userId: "me",
      expiresAt,
      status: "approved",
    });
    await db
      .insert(s.verification)
      .values({ id: "reset", identifier: "reset-password:id", value: "me", expiresAt });
    expect(await service.status(identity)).toMatchObject({
      canDelete: true,
      joinedOrganizationCount: 1,
    });
    const sharing = createSharingStore(db);
    invalidator.refreshSharingAccess.mockImplementation(async (vaultId) => {
      expect(await sharing.accessVersions(vaultId)).toContainEqual({
        userId: "me",
        accessVersion: 4,
      });
    });
    await remove();
    expect(invalidator.refreshSharingAccess).toHaveBeenCalledExactlyOnceWith("shared");
    expect(await db.select().from(s.sharingRevocation)).toEqual([]);
    expect(await db.select().from(s.session)).toEqual([]);
    expect(await db.select().from(s.deviceCode)).toEqual([]);
    expect(await db.select().from(s.verification)).toEqual([]);
    expect(await db.select().from(s.vault)).toEqual([expect.objectContaining({ id: "shared" })]);
    expect(await db.select().from(s.vaultKeyWrapper)).toMatchObject([wrappers[1]]);
    expect(await db.select().from(s.member)).toEqual([
      expect.objectContaining({ userId: "other" }),
    ]);
    expect(await db.select().from(s.invitation)).toEqual([]);
    expect(await db.select().from(s.vaultKeyRequest)).toEqual([
      expect.objectContaining({ approvedBy: null, status: "completed" }),
    ]);
    expect(await sharing.accessVersions("shared")).toEqual([{ userId: "other", accessVersion: 1 }]);
    await expect(remove()).rejects.toMatchObject({ status: 401 });
  });

  it("keeps pending revocations across retries and newer refreshes, even after leaving an organization", async () => {
    const { db, remove, invalidator, addVault } = await setup();
    await addVault("shared", "other");
    await db
      .insert(s.vaultMembership)
      .values({ userId: "me", vaultId: "shared", status: "revoked", accessVersion: 2 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    invalidator.refreshSharingAccess.mockRejectedValueOnce(new Error("unavailable"));
    await remove();
    const sharing = createSharingStore(db);
    const [task] = await sharing.refreshes();
    await db.update(s.sharingRefresh).set({ revision: "newer" });
    await sharing.finishRefresh("shared", task.revision);
    expect(await sharing.accessVersions("shared")).toEqual([{ userId: "me", accessVersion: 3 }]);
    expect(await flushSharingRefreshes(sharing, invalidator)).toBe(true);
    expect(await sharing.accessVersions("shared")).toEqual([]);
  });

  it("forgets all invitations for the deleted email but preserves other invitations and the organization's audit history", async () => {
    const { db, remove } = await setup();
    const sharing = createSharingStore(db);
    const invitation = {
      organizationId: "other",
      inviterId: "other",
      expiresAt: new Date(Date.now() + 60000),
    };
    await db.insert(s.invitation).values([
      ...["accepted", "rejected", "canceled", "pending"].map((status) => ({
        ...invitation,
        id: status,
        status,
        email: "ME@example.com",
      })),
      { ...invitation, id: "unrelated", email: "someone@example.com", status: "accepted" },
    ]);
    await sharing.audit("other", "me", "invitation_accepted", "accepted");
    await remove();
    expect(await db.select({ id: s.invitation.id }).from(s.invitation)).toEqual([
      { id: "unrelated" },
    ]);
    expect(await db.select().from(s.sharingAudit)).toMatchObject([
      { action: "invitation_accepted" },
    ]);
  });

  it("retries a failed deletion refresh even behind a full batch of unavailable vaults", async () => {
    const { db, addVault, addMember, remove, invalidator } = await setup();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const backlog = Array.from({ length: 100 }, (_, i) => "offline-" + i);
    await db.insert(s.vault).values(
      backlog.map((id) => ({
        id,
        name: id,
        organizationId: "other",
        activeKeyVersion: 1,
      })),
    );
    await db
      .insert(s.sharingRefresh)
      .values(backlog.map((vaultId) => ({ vaultId, revision: "old", createdAt: 1 })));
    await addVault("shared", "other");
    await addMember("me", "other");
    await db
      .insert(s.vaultMembership)
      .values({ userId: "me", vaultId: "shared", status: "active" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    invalidator.refreshSharingAccess.mockRejectedValueOnce(new Error("offline"));
    await remove();
    expect(invalidator.refreshSharingAccess).toHaveBeenCalledExactlyOnceWith("shared");
    const sharing = createSharingStore(db);
    expect(await sharing.accessVersions("shared")).toEqual([{ userId: "me", accessVersion: 2 }]);
    const replacement = { vaultId: "offline-0", revision: "newer", createdAt: 2 };
    invalidator.refreshSharingAccess.mockImplementationOnce(async () => {
      await db
        .update(s.sharingRefresh)
        .set(replacement)
        .where(eq(s.sharingRefresh.vaultId, replacement.vaultId));
      throw new Error("offline");
    });
    invalidator.refreshSharingAccess.mockImplementation(async (id) => {
      if (id !== "shared") throw new Error("offline");
    });
    expect(await flushSharingRefreshes(sharing, invalidator)).toBe(false);
    expect(await sharing.refreshes()).toContainEqual(replacement);
    expect(await flushSharingRefreshes(sharing, invalidator)).toBe(false);
    expect(await sharing.accessVersions("shared")).toEqual([]);
    expect(await db.select().from(s.sharingRefresh)).toHaveLength(100);
  });

  it("rolls back every change if a dependent write fails", async () => {
    const { db, remove, addVault, addMember, invalidator } = await setup();
    await addMember("me", "other");
    await addVault("shared", "other");
    await db
      .insert(s.vaultMembership)
      .values({ userId: "me", vaultId: "shared", status: "active" });
    const previous = { vaultId: "shared", revision: "previous", createdAt: 1 };
    await db.insert(s.sharingRefresh).values(previous);
    await db.run(
      sql`create trigger fail_delete before delete on user begin select raise(abort, 'blocked'); end`,
    );
    await expect(remove()).rejects.toThrow();
    expect(await db.select().from(s.organization)).toHaveLength(2);
    expect(await db.select().from(s.user)).toHaveLength(2);
    expect(await db.select().from(s.sharingRefresh)).toEqual([previous]);
    expect(await db.select().from(s.sharingRevocation)).toEqual([]);
    expect(invalidator.refreshSharingAccess).not.toHaveBeenCalled();
  });

  it("leaves a paid organization on Community without changing its subscription", async () => {
    const { db, addMember, billing, service, remove } = await setup();
    await addMember("me", "other", "admin");
    await billing.upsertPolarSubscription({
      id: "local",
      organizationId: "other",
      productId: "plan",
      status: "active",
      periodEnd: null,
      periodStart: null,
      cancelAtPeriodEnd: false,
      polarCustomerId: "customer",
      polarSubscriptionId: "sub",
      polarCheckoutId: null,
    });
    expect(await service.status(identity)).toMatchObject({
      canDelete: true,
      joinedOrganizationCount: 1,
    });
    await remove();
    expect(await db.select().from(s.member)).toMatchObject([
      { organizationId: "other", userId: "other" },
    ]);
    expect(await db.select().from(s.polarSubscription)).toMatchObject([
      { organizationId: "other", status: "active" },
    ]);
  });

  it("checks every stored subscription and waits for the final paid period to end", async () => {
    const { db, service, remove } = await setup();
    const expired = {
      organizationId: "me",
      productId: "plan",
      status: "canceled",
      periodEnd: new Date(0),
      polarCustomerId: "customer",
    };
    await db.insert(s.polarSubscription).values(
      Array.from({ length: 12 }, (_, i) => ({
        ...expired,
        id: "old-" + i,
        polarSubscriptionId: "old-" + i,
      })),
    );
    expect((await service.status(identity)).canDelete).toBe(true);
    const end = new Date(Date.now() + 60000);
    await db.insert(s.polarSubscription).values({
      ...expired,
      id: "latest",
      polarSubscriptionId: "latest",
      cancelAtPeriodEnd: true,
      periodEnd: end,
    });
    expect(await service.status(identity)).toMatchObject({
      canDelete: false,
      organizations: [{ subscription: { status: "canceled", periodEnd: end.toISOString() } }],
    });
    await expect(remove()).rejects.toMatchObject({ status: 409 });
    await db.update(s.polarSubscription).set({ periodEnd: new Date(0) });
    await remove();
    expect(await db.select().from(s.polarSubscription)).toEqual([]);
  });
});

describe("billing cutoff", () => {
  it.each(["active", "trialing", "past_due", "paused", "incomplete", "unknown"])(
    "blocks %s even after the recorded date",
    (status) => {
      expect(
        subscriptionBlocksDeletion(
          { id: "s", status, cancelAtPeriodEnd: true, periodEnd: new Date(50) },
          100,
        ),
      ).toBe(true);
    },
  );
  it.each(["canceled", "unpaid"])("waits for a valid period end for %s", (status) => {
    const subscription = { id: "s", status, cancelAtPeriodEnd: true, periodEnd: new Date(101) };
    expect(subscriptionBlocksDeletion(subscription, 100)).toBe(true);
    expect(subscriptionBlocksDeletion(subscription, 101)).toBe(false);
    expect(subscriptionBlocksDeletion({ ...subscription, periodEnd: null }, 100)).toBe(true);
    expect(subscriptionBlocksDeletion({ ...subscription, periodEnd: new Date(NaN) }, 100)).toBe(
      true,
    );
  });
  it("allows incomplete_expired without a billing period", () => {
    expect(
      subscriptionBlocksDeletion(
        {
          id: "s",
          status: "incomplete_expired",
          cancelAtPeriodEnd: false,
          periodEnd: null,
        },
        100,
      ),
    ).toBe(false);
  });
});
