import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { VaultApplicationError } from "../errors";

import type { AppDb } from "../../../db/client";
import * as schema from "../../../db/d1";
import type { VaultBootstrapRecord, VaultKeyEnvelope, VaultKeyWrapperRecord } from "../types";

import { readAccessibleVaultRowForUser, toVaultRecord } from "./vaults";

export function createKeysStore(db: AppDb) {
	return {
		async readVaultBootstrapForUser(
			userId: string,
			vaultId: string,
		): Promise<VaultBootstrapRecord | null> {
			const vault = await readAccessibleVaultRowForUser(db, userId, vaultId);
			if (!vault) {
				return null;
			}

			const wrapperRows = await db
				.select()
				.from(schema.vaultKeyWrapper)
				.where(
					and(
						eq(schema.vaultKeyWrapper.vaultId, vaultId),
						isNull(schema.vaultKeyWrapper.revokedAt),
						or(
							eq(schema.vaultKeyWrapper.userId, userId),
							and(isNull(schema.vaultKeyWrapper.userId), sql`${vault.sharedAt === null}`),
						),
					),
				)
				.orderBy(asc(schema.vaultKeyWrapper.createdAt));

			return {
				vault: toVaultRecord(vault),
				wrappers: wrapperRows.map(toVaultKeyWrapperRecord),
			};
		},

		async upsertPasswordWrapperForUser(
			userId: string,
			vaultId: string,
			envelope: VaultKeyEnvelope,
		): Promise<VaultKeyWrapperRecord> {
			const authorized = sql`exists (select 1 from vault v join vault_membership m on m.vault_id=v.id join member o on o.organization_id=v.organization_id and o.user_id=m.user_id where v.id=${vaultId} and v.deleted_at is null and m.user_id=${userId} and m.status='active' and v.active_key_version=${envelope.keyVersion})`;
			const [rows] = await db.batch([
				db
					.insert(schema.vaultKeyWrapper)
					.select(
						sql`select ${crypto.randomUUID()}, ${vaultId}, ${envelope.keyVersion}, 'password', ${userId}, ${JSON.stringify(envelope)}, ${Date.now()}, null where ${authorized}`,
					)
					.onConflictDoUpdate({
						target: [
							schema.vaultKeyWrapper.vaultId,
							schema.vaultKeyWrapper.kind,
							schema.vaultKeyWrapper.userId,
						],
						set: { envelopeJson: envelope, revokedAt: null },
					})
					.returning(),
				// Migration 0007 copied legacy wrappers without removing the originals.
				// Retire every unscoped password still served for this personal vault.
				db
					.update(schema.vaultKeyWrapper)
					.set({ revokedAt: new Date() })
					.where(
						and(
							eq(schema.vaultKeyWrapper.vaultId, vaultId),
							eq(schema.vaultKeyWrapper.kind, "password"),
							isNull(schema.vaultKeyWrapper.userId),
							isNull(schema.vaultKeyWrapper.revokedAt),
							sql`exists (select 1 from vault where id=${vaultId} and shared_at is null)`,
							authorized,
						),
					),
				// An older recovery must not overwrite a password that was just changed.
				db
					.update(schema.vaultKeyRequest)
					.set({ status: "canceled", envelopeJson: null })
					.where(
						and(
							eq(schema.vaultKeyRequest.vaultId, vaultId),
							eq(schema.vaultKeyRequest.userId, userId),
							sql`${schema.vaultKeyRequest.status} in ('pending','approved')`,
							authorized,
						),
					),
			]);
			if (!rows[0]) throw new VaultApplicationError("forbidden");
			return toVaultKeyWrapperRecord(rows[0]);
		},
	};
}

function toVaultKeyWrapperRecord(row: typeof schema.vaultKeyWrapper.$inferSelect): VaultKeyWrapperRecord {
	return {
		id: row.id,
		vaultId: row.vaultId,
		keyVersion: row.keyVersion,
		kind: row.kind as VaultKeyWrapperRecord["kind"],
		userId: row.userId,
		envelope: row.envelopeJson,
		createdAt: row.createdAt,
		revokedAt: row.revokedAt,
	};
}
