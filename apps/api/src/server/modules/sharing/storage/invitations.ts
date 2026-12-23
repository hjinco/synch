import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";
import type { CreateInvitation, InvitationRecord } from "./contracts";

import { queueVaultRefreshes } from "../../../db/vault-access-refresh";

export function createInvitationsStore(db: AppDb) {
  return {
    async claimInvitationDelivery(invite: InvitationRecord): Promise<boolean> {
      const now = Date.now();
      const rows =
        await db.all(sql`INSERT INTO sharing_audit (id, organization_id, actor_id, action, target_id, created_at)
      SELECT ${crypto.randomUUID()}, ${invite.organizationId}, ${invite.inviterId}, 'invitation_delivery', ${invite.id}, ${now}
      WHERE NOT EXISTS (SELECT 1 FROM sharing_audit WHERE target_id=${invite.id} AND action='invitation_delivery' AND created_at>${now - 60000})
      AND (SELECT count(*) FROM sharing_audit WHERE organization_id=${invite.organizationId} AND action='invitation_delivery' AND created_at>${now - 3600000})<20 RETURNING id`);
      return rows.length > 0;
    },
    async invitations(organizationId: string) {
      return db
        .select()
        .from(s.invitation)
        .where(eq(s.invitation.organizationId, organizationId))
        .orderBy(desc(s.invitation.createdAt))
        .limit(100);
    },
    async createInvitation(input: CreateInvitation) {
      const id = crypto.randomUUID();
      const now = Date.now();
      const expires = now + 48 * 60 * 60 * 1000;
      // A single conditional INSERT reserves the seat, including concurrent invitations.
      const rows = await db.all<{ id: string }>(sql`
      INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
      SELECT ${id}, ${input.organizationId}, ${input.email}, ${input.role}, 'pending', ${expires}, ${now}, ${input.inviterId}
      WHERE NOT EXISTS (SELECT 1 FROM invitation WHERE organization_id=${input.organizationId} AND lower(email)=${input.email} AND status='pending' AND expires_at>${now})
      AND NOT EXISTS (SELECT 1 FROM member JOIN user ON user.id=member.user_id WHERE member.organization_id=${input.organizationId} AND lower(user.email)=${input.email})
      AND (${input.memberLimit}=0 OR (
        (SELECT count(*) FROM member WHERE organization_id=${input.organizationId}) +
        (SELECT count(*) FROM invitation WHERE organization_id=${input.organizationId} AND status='pending' AND expires_at>${now})
      ) < ${input.memberLimit}) RETURNING id`);
      if (!rows.length) return null;
      return invitation(db, id);
    },
    async setInvitationStatus(id: string, status: string) {
      await db
        .update(s.invitation)
        .set({ status })
        .where(and(eq(s.invitation.id, id), eq(s.invitation.status, "pending")));
    },

    async acceptInvitation(invite: InvitationRecord, userId: string) {
      // Membership, sharing state and acceptance are atomic. A conditional source prevents replay
      // after cancellation, expiry or prior acceptance from restoring revoked access.
      const pending = sql`exists (select 1 from invitation where id=${invite.id} and status='pending' and expires_at>${Date.now()})`;
      const memberId = crypto.randomUUID();
      const [, , tasks, accepted] = await db.batch([
        db.insert(s.member).select(
          db
            .select({
              id: sql<string>`${memberId}`.as("id"),
              organizationId: sql<string>`${invite.organizationId}`.as("organizationId"),
              userId: sql<string>`${userId}`.as("userId"),
              role: sql<string>`${invite.role ?? "member"}`.as("role"),
              createdAt: sql<Date>`${Date.now()}`.as("createdAt"),
            })
            .from(s.invitation)
            .where(
              and(
                eq(s.invitation.id, invite.id),
                pending,
                sql`not exists (select 1 from member where organization_id=${invite.organizationId} and user_id=${userId})`,
              ),
            ),
        ),
        db
          .update(s.vault)
          .set({ sharedAt: sql`coalesce(${s.vault.sharedAt}, ${Date.now()})` })
          .where(
            and(
              eq(s.vault.organizationId, invite.organizationId),
              isNull(s.vault.deletedAt),
              pending,
            ),
          ),
        queueVaultRefreshes(
          db,
          eq(s.vault.organizationId, invite.organizationId),
          isNull(s.vault.deletedAt),
          pending,
        ).returning(),
        db
          .update(s.invitation)
          .set({ status: "accepted" })
          .where(and(eq(s.invitation.id, invite.id), pending))
          .returning({ id: s.invitation.id }),
      ]);
      return accepted.length > 0 ? tasks : null;
    },
    invitation: (id: string) => invitation(db, id),
  };
}

async function invitation(db: AppDb, invitationId: string) {
  const [row] = await db
    .select()
    .from(s.invitation)
    .where(eq(s.invitation.id, invitationId))
    .limit(1);
  return row ?? null;
}
