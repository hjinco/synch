import type { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import { resolveBunAsset } from "./assets";
import * as doSchema from "../../../server/db/do";
import { purgeCoordinatorState, type CoordinatorStorageLifecycle } from "../../../server/engine";

const DEFAULT_MIGRATIONS_FOLDER = resolveBunAsset("drizzle-do");

export class SqliteCoordinatorStorage implements CoordinatorStorageLifecycle {
  constructor(
    private readonly sqlite: Database,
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
