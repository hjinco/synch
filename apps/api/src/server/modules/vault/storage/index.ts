import type { AppDb } from "../../../db/client";
import type { VaultStore, VaultLifecycleStore } from "./contracts";

import { createKeysStore } from "./keys";
import { createLifecycleStore } from "./lifecycle";
import { createVaultQueries } from "./vaults";

export function createVaultStore(db: AppDb) {
  return {
    ...createVaultQueries(db),
    ...createLifecycleStore(db),
    ...createKeysStore(db),
  } satisfies VaultStore & VaultLifecycleStore;
}
