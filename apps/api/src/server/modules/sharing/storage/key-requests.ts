import { and, asc, eq, exists, gt, inArray, isNull, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";
import type { KeyRequest, PasswordEnvelope } from "../types";

import { queueVaultRefreshes } from "../../../db/vault-access-refresh";

export function createKeyRequestsStore(db: AppDb) {
  return {
    async pruneExpiredRequests() {
      await db
        .update(s.vaultKeyRequest)
        .set({ status: "canceled", envelopeJson: null })
        .where(
          and(
            sql`${s.vaultKeyRequest.expiresAt}<=${Date.now()}`,
            inArray(s.vaultKeyRequest.status, ["pending", "approved"]),
          ),
        );
    },
    async keyRequests(vaultId: string) {
      return db
        .select()
        .from(s.vaultKeyRequest)
        .where(
          and(
            eq(s.vaultKeyRequest.vaultId, vaultId),
            inArray(s.vaultKeyRequest.status, ["pending", "approved"]),
            gt(s.vaultKeyRequest.expiresAt, Date.now()),
          ),
        )
        .orderBy(asc(s.vaultKeyRequest.createdAt));
    },
    async keyRequest(id: string) {
      const [row] = await db
        .select()
        .from(s.vaultKeyRequest)
        .where(eq(s.vaultKeyRequest.id, id))
        .limit(1);
      return row ?? null;
    },
    async createKeyRequest(input: KeyRequest) {
      await db.batch([
        db
          .update(s.vaultKeyRequest)
          .set({ status: "canceled", envelopeJson: null })
          .where(
            and(
              eq(s.vaultKeyRequest.vaultId, input.vaultId),
              eq(s.vaultKeyRequest.userId, input.userId),
              inArray(s.vaultKeyRequest.status, ["pending", "approved"]),
            ),
          ),
        db.insert(s.vaultKeyRequest).values(input),
      ]);
    },
    async approveKeyRequest(id: string, approvedBy: string, envelopeJson: string) {
      return (
        (
          await db
            .update(s.vaultKeyRequest)
            .set({ status: "approved", approvedBy, envelopeJson })
            .where(
              and(
                eq(s.vaultKeyRequest.id, id),
                eq(s.vaultKeyRequest.status, "pending"),
                gt(s.vaultKeyRequest.expiresAt, Date.now()),
                sql`exists (select 1 from vault_membership a join vault v on v.id=a.vault_id join member o on o.organization_id=v.organization_id and o.user_id=a.user_id where a.vault_id=vault_key_request.vault_id and a.user_id=${approvedBy} and a.status='active' and o.role in ('owner','admin') and v.deleted_at is null)`,
                sql`exists (select 1 from vault_membership m where m.vault_id=vault_key_request.vault_id and m.user_id=vault_key_request.user_id and m.access_version=vault_key_request.access_version and m.status in ('active','pending_key'))`,
              ),
            )
            .returning()
        ).length > 0
      );
    },
    async passwordWrapper(vaultId: string, userId: string) {
      return (
        (
          await db
            .select()
            .from(s.vaultKeyWrapper)
            .where(
              and(
                eq(s.vaultKeyWrapper.vaultId, vaultId),
                eq(s.vaultKeyWrapper.userId, userId),
                eq(s.vaultKeyWrapper.kind, "password"),
                isNull(s.vaultKeyWrapper.revokedAt),
              ),
            )
            .limit(1)
        )[0]?.envelopeJson ?? null
      );
    },
    async completeKeyRequest(request: KeyRequest, envelope: PasswordEnvelope) {
      const current = and(
        eq(s.vaultKeyRequest.id, request.id),
        eq(s.vaultKeyRequest.status, "approved"),
        gt(s.vaultKeyRequest.expiresAt, Date.now()),
        sql`exists (select 1 from vault_membership m join member o on o.user_id=m.user_id join vault v on v.id=m.vault_id and v.organization_id=o.organization_id where m.vault_id=${request.vaultId} and m.user_id=${request.userId} and m.access_version=${request.accessVersion} and m.status in ('active','pending_key'))`,
      );
      const currentRequestExists = exists(
        db.select({ id: s.vaultKeyRequest.id }).from(s.vaultKeyRequest).where(current),
      );
      const [, , tasks, completed] = await db.batch([
        db
          .insert(s.vaultKeyWrapper)
          .select(
            db
              .select({
                id: sql<string>`${crypto.randomUUID()}`.as("id"),
                vaultId: sql<string>`${request.vaultId}`.as("vaultId"),
                keyVersion: sql<number>`${envelope.keyVersion}`.as("keyVersion"),
                kind: sql<string>`'password'`.as("kind"),
                userId: sql<string>`${request.userId}`.as("userId"),
                envelopeJson: sql<PasswordEnvelope>`${JSON.stringify(envelope)}`.as("envelopeJson"),
                createdAt: sql<Date>`${Date.now()}`.as("createdAt"),
                revokedAt: sql<Date>`null`.as("revokedAt"),
              })
              .from(s.vaultKeyRequest)
              .where(current),
          )
          .onConflictDoUpdate({
            target: [s.vaultKeyWrapper.vaultId, s.vaultKeyWrapper.kind, s.vaultKeyWrapper.userId],
            set: { envelopeJson: envelope, revokedAt: null },
          }),
        db
          .update(s.vaultMembership)
          .set({ status: "active", revokedAt: null })
          .where(
            and(
              eq(s.vaultMembership.vaultId, request.vaultId),
              eq(s.vaultMembership.userId, request.userId),
              eq(s.vaultMembership.accessVersion, request.accessVersion),
              currentRequestExists,
            ),
          ),
        queueVaultRefreshes(db, eq(s.vault.id, request.vaultId), currentRequestExists).returning(),
        db
          .update(s.vaultKeyRequest)
          .set({ status: "completed", envelopeJson: null })
          .where(current)
          .returning({ id: s.vaultKeyRequest.id }),
      ]);
      return completed.length > 0 ? tasks : null;
    },
  };
}
