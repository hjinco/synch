import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";

import { queueVaultRefreshes } from "../../../db/vault-access-refresh";

export function createOrganizationsStore(db: AppDb) {
  return {
    async organizations(userId: string) {
      return db
        .select({
          id: s.organization.id,
          name: s.organization.name,
          role: s.member.role,
        })
        .from(s.organization)
        .innerJoin(s.member, eq(s.member.organizationId, s.organization.id))
        .where(eq(s.member.userId, userId))
        .orderBy(asc(s.member.createdAt));
    },
    async membership(organizationId: string, userId: string) {
      const [row] = await db
        .select()
        .from(s.member)
        .where(and(eq(s.member.organizationId, organizationId), eq(s.member.userId, userId)))
        .limit(1);
      return row ?? null;
    },
    async user(userId: string) {
      const [row] = await db.select().from(s.user).where(eq(s.user.id, userId)).limit(1);
      return row ?? null;
    },
    async members(organizationId: string, userId?: string) {
      return db
        .select({
          id: s.member.userId,
          name: s.user.name,
          email: s.user.email,
          role: s.member.role,
        })
        .from(s.member)
        .innerJoin(s.user, eq(s.user.id, s.member.userId))
        .where(
          and(
            eq(s.member.organizationId, organizationId),
            userId === undefined ? undefined : eq(s.member.userId, userId),
          ),
        );
    },
    async organization(organizationId: string) {
      const [row] = await db
        .select()
        .from(s.organization)
        .where(eq(s.organization.id, organizationId))
        .limit(1);
      return row ?? null;
    },
    async rename(organizationId: string, name: string) {
      await db.update(s.organization).set({ name }).where(eq(s.organization.id, organizationId));
    },
    async audit(organizationId: string, actorId: string, action: string, targetId: string) {
      await db.insert(s.sharingAudit).values({
        id: crypto.randomUUID(),
        organizationId,
        actorId,
        action,
        targetId,
        createdAt: Date.now(),
      });
    },
    async changeOrganizationRole(organizationId: string, userId: string, role: string) {
      // Demotion removes management authority, while membership still grants vault access.
      await db
        .update(s.member)
        .set({ role })
        .where(
          and(
            eq(s.member.organizationId, organizationId),
            eq(s.member.userId, userId),
            ne(s.member.role, "owner"),
          ),
        );
    },

    async removeOrganizationMember(organizationId: string, userId: string) {
      // Resolve the organization's vaults inside the transaction so enrollment in a
      // concurrently created vault cannot escape removal. Keep version tombstones.
      const vaultIds = sql`(select id from vault where organization_id=${organizationId})`;
      const now = Date.now();
      await db.batch([
        db
          .update(s.vaultMembership)
          .set({
            status: "revoked",
            revokedAt: new Date(now),
            accessVersion: sql`${s.vaultMembership.accessVersion}+1`,
          })
          .where(
            and(
              inArray(s.vaultMembership.vaultId, vaultIds),
              eq(s.vaultMembership.userId, userId),
              ne(s.vaultMembership.status, "revoked"),
            ),
          ),
        db
          .update(s.vaultKeyWrapper)
          .set({ revokedAt: new Date(now) })
          .where(
            and(inArray(s.vaultKeyWrapper.vaultId, vaultIds), eq(s.vaultKeyWrapper.userId, userId)),
          ),
        db
          .update(s.vaultKeyRequest)
          .set({ status: "canceled", envelopeJson: null })
          .where(
            and(inArray(s.vaultKeyRequest.vaultId, vaultIds), eq(s.vaultKeyRequest.userId, userId)),
          ),
        queueVaultRefreshes(db, eq(s.vault.organizationId, organizationId)),
        db
          .delete(s.member)
          .where(and(eq(s.member.organizationId, organizationId), eq(s.member.userId, userId))),
      ]);
    },
  };
}
