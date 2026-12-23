import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";

export function createAccessStore(db: AppDb) {
  return {
    async accessVersions(vaultId: string) {
      return db
        .select({
          userId: s.vaultMembership.userId,
          accessVersion: s.vaultMembership.accessVersion,
        })
        .from(s.vaultMembership)
        .where(eq(s.vaultMembership.vaultId, vaultId))
        .unionAll(
          db
            .select({
              userId: s.sharingRevocation.userId,
              accessVersion: s.sharingRevocation.accessVersion,
            })
            .from(s.sharingRevocation)
            .where(eq(s.sharingRevocation.vaultId, vaultId)),
        );
    },
    async vault(vaultId: string) {
      const [row] = await db
        .select()
        .from(s.vault)
        .where(and(eq(s.vault.id, vaultId), isNull(s.vault.deletedAt)))
        .limit(1);
      return row ?? null;
    },
    async vaults(organizationId: string) {
      return db
        .select()
        .from(s.vault)
        .where(and(eq(s.vault.organizationId, organizationId), isNull(s.vault.deletedAt)));
    },
    async grants(vaultId: string) {
      return db
        .select({
          userId: s.vaultMembership.userId,
          status: s.vaultMembership.status,
          name: s.user.name,
          email: s.user.email,
        })
        .from(s.vaultMembership)
        .innerJoin(s.user, eq(s.user.id, s.vaultMembership.userId))
        .where(eq(s.vaultMembership.vaultId, vaultId));
    },
    async grant(vaultId: string, userId: string) {
      const [row] = await db
        .select()
        .from(s.vaultMembership)
        .where(and(eq(s.vaultMembership.vaultId, vaultId), eq(s.vaultMembership.userId, userId)))
        .limit(1);
      return row ?? null;
    },
    async organizationGrants(organizationId: string, userId?: string) {
      return db
        .select({
          vaultId: s.vaultMembership.vaultId,
          userId: s.vaultMembership.userId,
          isCreator: s.vaultMembership.isCreator,
          status: s.vaultMembership.status,
        })
        .from(s.vaultMembership)
        .innerJoin(s.vault, eq(s.vault.id, s.vaultMembership.vaultId))
        .where(
          and(
            eq(s.vault.organizationId, organizationId),
            isNull(s.vault.deletedAt),
            userId === undefined ? undefined : eq(s.vaultMembership.userId, userId),
          ),
        );
    },
    async ensureVaultEnrollment(vaultId: string, userId: string) {
      // Access is inherited from the organization for every current and future vault.
      // Persist only key setup and revocation versions; never reactivate an old key.
      await db
        .insert(s.vaultMembership)
        .select(
          sql`
			SELECT v.id, m.user_id, 1, 0, 'pending_key', ${Date.now()}, NULL
			FROM vault v JOIN member m ON m.organization_id=v.organization_id
			WHERE v.id=${vaultId} AND v.deleted_at IS NULL AND m.user_id=${userId}
		`,
        )
        .onConflictDoUpdate({
          target: [s.vaultMembership.vaultId, s.vaultMembership.userId],
          set: {
            status: "pending_key",
            revokedAt: null,
            accessVersion: sql`${s.vaultMembership.accessVersion}+1`,
          },
          setWhere: eq(s.vaultMembership.status, "revoked"),
        });
    },
  };
}
