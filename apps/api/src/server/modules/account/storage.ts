import { and, eq, inArray, like, sql } from "drizzle-orm";
import type { AppDb } from "../../db/client";
import * as s from "../../db/d1";
import { queueVaultRefreshes } from "../../db/vault-access-refresh";
import { RECENT_LOGIN_MS } from "./policy";
import type { AccountIdentity, DeletionState } from "./types";

function ownedOrganizations(userId: string) {
  return sql`(select organization_id from member where user_id = ${userId} and role = 'owner')`;
}

function currentSession({ userId, sessionId, email }: AccountIdentity, now: number) {
  return sql`from session join user on user.id = session.user_id
		where session.id = ${sessionId} and user.id = ${userId} and user.email = ${email}
		and session.expires_at > ${now}`;
}

export function createAccountStore(db: AppDb) {
  return {
    async read(identity: AccountIdentity): Promise<DeletionState | null> {
      const { userId } = identity;
      const owned = ownedOrganizations(userId);
      const [[session], organizations, subscriptions, [joined]] = await db.batch([
        db
          .select({ createdAt: s.session.createdAt })
          .from(s.session)
          .where(sql`id in (select session.id ${currentSession(identity, Date.now())})`),
        db
          .select({
            id: s.organization.id,
            name: s.organization.name,
            vaultCount: sql<number>`(select count(*) from vault where organization_id = organization.id and deleted_at is null)`,
            deletingVaultCount: sql<number>`(select count(*) from vault where organization_id = organization.id and deleted_at is not null)`,
            failedVaultCount: sql<number>`(select count(*) from vault v join vault_purge_job j on j.vault_id = v.id
						where v.organization_id = organization.id and v.deleted_at is not null and j.status = 'failed')`,
            otherMemberCount: sql<number>`(select count(distinct user_id) from member
						where organization_id = organization.id and user_id <> ${userId})`,
          })
          .from(s.organization)
          .where(inArray(s.organization.id, owned))
          .orderBy(s.organization.id),
        db
          .select({
            organizationId: s.polarSubscription.organizationId,
            id: s.polarSubscription.polarSubscriptionId,
            status: s.polarSubscription.status,
            cancelAtPeriodEnd: s.polarSubscription.cancelAtPeriodEnd,
            periodEnd: s.polarSubscription.periodEnd,
          })
          .from(s.polarSubscription)
          .where(inArray(s.polarSubscription.organizationId, owned)),
        db
          .select({ count: sql<number>`count(distinct organization_id)` })
          .from(s.member)
          .where(and(eq(s.member.userId, userId), sql`organization_id not in ${owned}`)),
      ]);
      if (!session) return null;
      return {
        signedInAt: session.createdAt.getTime(),
        organizations: organizations.map((org) => ({
          ...org,
          subscriptions: subscriptions.filter((sub) => sub.organizationId === org.id),
        })),
        joinedOrganizationCount: joined.count,
      };
    },

    async remove(identity: AccountIdentity, verified: { id: string }[]) {
      const { userId, email } = identity;
      const now = Date.now();
      const owned = ownedOrganizations(userId);
      const signedIn = sql`exists (select 1 ${currentSession(identity, now)}
				and session.created_at > ${now - RECENT_LOGIN_MS} and session.created_at <= ${now})`;
      const checked = JSON.stringify(verified.map((org) => org.id));

      // Gate the entire set, including newly owned organizations.
      const blocked = sql`exists (
				select 1 from organization o
				where o.id in ${owned} and (
					exists (select 1 from vault where organization_id = o.id)
					or exists (select 1 from member where organization_id = o.id and user_id <> ${userId})
					or o.id not in (select value from json_each(${checked}))
				)
			)`;
      // D1 and libSQL both serialize the batch. No later write can run if
      // the first statement left a single owned organization behind.
      const ready = sql`${signedIn} and not exists (select 1 from member
				where user_id = ${userId} and role = 'owner')`;
      const affected = sql`(select vault_id from vault_membership where user_id = ${userId})`;
      const [, tasks, , , , , , deleted] = await db.batch([
        db
          .delete(s.organization)
          .where(and(inArray(s.organization.id, owned), signedIn, sql`not ${blocked}`)),
        queueVaultRefreshes(db, inArray(s.vault.id, affected), ready).returning(),
        // Memberships cascade on user deletion. Keep revocation versions
        // until the corresponding refresh is acknowledged, even on retries.
        db.insert(s.sharingRevocation).select(sql`
					select vault_id, user_id, access_version + 1 from vault_membership
					where user_id = ${userId} and ${ready}`),
        db
          .update(s.vaultKeyRequest)
          .set({ approvedBy: null })
          .where(and(eq(s.vaultKeyRequest.approvedBy, userId), ready)),
        db.delete(s.deviceCode).where(and(eq(s.deviceCode.userId, userId), ready)),
        db
          .delete(s.verification)
          .where(
            and(
              like(s.verification.identifier, "reset-password:%"),
              eq(s.verification.value, userId),
              ready,
            ),
          ),
        // Even completed invitation links resolve by email. A new account
        // with the same address must not inherit the old invitations.
        db.delete(s.invitation).where(and(sql`lower(email) = ${email.toLowerCase()}`, ready)),
        db
          .delete(s.user)
          .where(and(eq(s.user.id, userId), ready))
          .returning({ id: s.user.id }),
      ]);
      return deleted.length ? tasks : null;
    },
  };
}

export type AccountStore = ReturnType<typeof createAccountStore>;
