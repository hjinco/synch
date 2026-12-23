import { and, asc, count, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { VaultApplicationError } from "../errors";

import type { AppDb } from "../../../db/client";
import * as schema from "../../../db/d1";
import { readDefaultOrganizationIdForUser } from "../../../db/default-organization";
import type { VaultAuthorizationFacts } from "../policy";
import type {
  AccessibleVaultRecord,
  VaultKeyWrapperInput,
  VaultListOptions,
  VaultRecord,
} from "../types";

export function createVaultQueries(db: AppDb) {
  return {
    async readVaultAuthorizationFacts(
      userId: string,
      vaultId: string,
    ): Promise<VaultAuthorizationFacts> {
      const rows = await db
        .select({
          vaultId: schema.vault.id,
          organizationId: schema.vault.organizationId,
          deletedAt: schema.vault.deletedAt,
          vaultMembershipStatus: schema.vaultMembership.status,
          organizationRole: schema.member.role,
        })
        .from(schema.vault)
        .leftJoin(
          schema.vaultMembership,
          and(
            eq(schema.vaultMembership.vaultId, schema.vault.id),
            eq(schema.vaultMembership.userId, userId),
          ),
        )
        .leftJoin(
          schema.member,
          and(
            eq(schema.member.organizationId, schema.vault.organizationId),
            eq(schema.member.userId, userId),
          ),
        )
        .where(eq(schema.vault.id, vaultId))
        .limit(1);

      const row = rows[0];
      return {
        vault: row
          ? {
              organizationId: row.organizationId,
              deleted: row.deletedAt !== null,
            }
          : null,
        vaultMembership:
          row?.vaultMembershipStatus !== null && row?.vaultMembershipStatus !== undefined
            ? {
                status: row.vaultMembershipStatus,
              }
            : null,
        organizationRole: row?.organizationRole ?? null,
      };
    },

    async listVaultsForUser(
      userId: string,
      options: VaultListOptions = {},
    ): Promise<VaultRecord[]> {
      const deletionFilter = options.includeDeleting ? undefined : isNull(schema.vault.deletedAt);
      const rows = await db
        .select({
          ...getTableColumns(schema.vault),
          purgeStatus: schema.vaultPurgeJob.status,
          purgeError: schema.vaultPurgeJob.lastError,
          storageUsedBytes: schema.vaultSyncStatus.storageUsedBytes,
          storageLimitBytes: schema.vaultSyncStatus.storageLimitBytes,
        })
        .from(schema.vault)
        .leftJoin(schema.vaultPurgeJob, eq(schema.vaultPurgeJob.vaultId, schema.vault.id))
        .leftJoin(schema.vaultSyncStatus, eq(schema.vaultSyncStatus.vaultId, schema.vault.id))
        .innerJoin(schema.member, eq(schema.member.organizationId, schema.vault.organizationId))
        .where(
          and(
            eq(schema.member.userId, userId),
            options.organizationId !== undefined
              ? eq(schema.vault.organizationId, options.organizationId)
              : undefined,
            deletionFilter,
          ),
        )
        .orderBy(asc(schema.vault.createdAt));
      return rows.map(toVaultRecord);
    },

    async readAccessibleVaultForUser(
      userId: string,
      vaultId: string,
    ): Promise<AccessibleVaultRecord | null> {
      const row = await readAccessibleVaultRowForUser(db, userId, vaultId);
      return row
        ? {
            ...toVaultRecord(row),
            sharedAt: row.sharedAt,
            accessVersion: row.accessVersion,
          }
        : null;
    },

    async countVaultsForOrganization(organizationId: string): Promise<number> {
      const [row] = await db
        .select({ total: count() })
        .from(schema.vault)
        .where(
          and(eq(schema.vault.organizationId, organizationId), isNull(schema.vault.deletedAt)),
        );
      return row.total;
    },

    async listActiveVaultIdsForOrganization(organizationId: string): Promise<string[]> {
      const rows = await db
        .select({
          id: schema.vault.id,
        })
        .from(schema.vault)
        .where(and(eq(schema.vault.organizationId, organizationId), isNull(schema.vault.deletedAt)))
        .orderBy(asc(schema.vault.createdAt));

      return rows.map((row) => row.id);
    },

    async vaultNameExistsForOrganization(organizationId: string, name: string): Promise<boolean> {
      const rows = await db
        .select({
          id: schema.vault.id,
        })
        .from(schema.vault)
        .where(
          and(
            eq(schema.vault.organizationId, organizationId),
            eq(schema.vault.name, name),
            isNull(schema.vault.deletedAt),
          ),
        )
        .limit(1);

      return rows.length > 0;
    },

    async createVaultForUser(
      userId: string,
      organizationId: string,
      name: string,
      initialWrapper: VaultKeyWrapperInput,
      maxVaults = 0,
    ): Promise<VaultRecord> {
      const vaultId = crypto.randomUUID();
      const now = Date.now();
      // D1/libSQL batch is atomic; the conditional INSERT reserves the quota slot.
      // Dependent writes select that row, so a failed reservation creates nothing.
      const [rows] = await db.batch([
        db
          .insert(schema.vault)
          .select(
            sql`SELECT ${vaultId}, ${organizationId}, ${name}, CASE WHEN (SELECT count(*) FROM member WHERE organization_id=${organizationId})>1 THEN ${now} ELSE null END, ${initialWrapper.envelope.keyVersion}, ${now}, null
          WHERE (${maxVaults}=0 OR (SELECT count(*) FROM vault WHERE organization_id=${organizationId} AND deleted_at IS NULL)<${maxVaults})
          AND EXISTS (SELECT 1 FROM member WHERE organization_id=${organizationId} AND user_id=${userId} AND role IN ('owner','admin'))`,
          )
          .returning(),
        db
          .insert(schema.vaultKeyWrapper)
          .select(
            sql`SELECT ${crypto.randomUUID()}, ${vaultId}, ${initialWrapper.envelope.keyVersion}, ${initialWrapper.kind}, ${userId}, ${JSON.stringify(initialWrapper.envelope)}, ${now}, null FROM vault WHERE id=${vaultId}`,
          ),
        db
          .insert(schema.vaultMembership)
          .select(
            sql`SELECT ${vaultId}, ${userId}, 1, 1, 'active', ${now}, null FROM vault WHERE id=${vaultId}`,
          ),
      ]);
      if (!rows[0])
        throw new VaultApplicationError("vault_limit_exceeded", {
          planName: "Organization",
          limit: maxVaults,
        });
      return toVaultRecord(rows[0]);
    },

    readDefaultOrganizationIdForUser(userId: string): Promise<string | null> {
      return readDefaultOrganizationIdForUser(db, userId);
    },

    async readVaultOrganizationId(vaultId: string): Promise<string | null> {
      const rows = await db
        .select({
          organizationId: schema.vault.organizationId,
        })
        .from(schema.vault)
        .where(and(eq(schema.vault.id, vaultId), isNull(schema.vault.deletedAt)))
        .limit(1);

      return rows[0]?.organizationId ?? null;
    },
  };
}

export async function readAccessibleVaultRowForUser(
  db: AppDb,
  userId: string,
  vaultId: string,
): Promise<(typeof schema.vault.$inferSelect & { accessVersion: number }) | null> {
  const rows = await db
    .select({
      ...getTableColumns(schema.vault),
      accessVersion: schema.vaultMembership.accessVersion,
    })
    .from(schema.vault)
    .innerJoin(schema.vaultMembership, eq(schema.vaultMembership.vaultId, schema.vault.id))
    .innerJoin(schema.member, eq(schema.member.organizationId, schema.vault.organizationId))
    .where(
      and(
        eq(schema.vault.id, vaultId),
        eq(schema.vaultMembership.userId, userId),
        eq(schema.vaultMembership.status, "active"),
        eq(schema.member.userId, userId),
        isNull(schema.vault.deletedAt),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

export function toVaultRecord(
  row: typeof schema.vault.$inferSelect & {
    purgeStatus?: VaultRecord["purgeStatus"];
    purgeError?: VaultRecord["purgeError"];
    storageUsedBytes?: number | null;
    storageLimitBytes?: number | null;
  },
): VaultRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    activeKeyVersion: row.activeKeyVersion,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    purgeStatus: row.purgeStatus ?? null,
    purgeError: row.purgeError ?? null,
    storageUsedBytes: row.storageUsedBytes ?? 0,
    storageLimitBytes: row.storageLimitBytes ?? 0,
  };
}
