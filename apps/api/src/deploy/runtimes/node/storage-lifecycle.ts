import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

import { resolveNodeAsset } from "./assets";
import * as doSchema from "../../../server/db/do";
import { purgeCoordinatorState, type CoordinatorStorageLifecycle } from "../../../server/engine";

const DEFAULT_MIGRATIONS_FOLDER = resolveNodeAsset("drizzle-do");

export class SqliteCoordinatorStorage implements CoordinatorStorageLifecycle {
	constructor(
		private readonly sqlite: Database.Database,
		private readonly migrationsFolder: string = DEFAULT_MIGRATIONS_FOLDER,
	) {}

	async migrate(): Promise<void> {
		const db = drizzle(this.sqlite, { schema: doSchema });
		migrate(db, { migrationsFolder: this.migrationsFolder });
	}

	async purgeVaultState(): Promise<void> {
		purgeCoordinatorState(drizzle(this.sqlite, { schema: doSchema }));
	}
}
