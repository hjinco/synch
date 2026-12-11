import { and, eq } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";

export function createRefreshStore(db: AppDb) {
	return {
		async refreshes() {
			return db.select().from(s.sharingRefresh).limit(100);
		},
		async finishRefresh(vaultId: string, revision: string) {
			await db
				.delete(s.sharingRefresh)
				.where(and(eq(s.sharingRefresh.vaultId, vaultId), eq(s.sharingRefresh.revision, revision)));
		},
	};
}
