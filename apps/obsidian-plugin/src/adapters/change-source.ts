import type { Plugin } from "obsidian";

import type {
  SyncChangeSource,
  SyncChangeSourceContext,
} from "@synch/sync-client/runtime";
import type { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { SyncVaultEventHandler } from "./vault-event-handler";
import type { VaultEventReadiness } from "./startup-vault-changes";

export interface ObsidianSyncChangeSourceDeps {
  plugin: Plugin;
  vaultAdapter: ObsidianSyncVaultAdapter;
  readiness: VaultEventReadiness;
}

export class ObsidianSyncChangeSource implements SyncChangeSource {
  constructor(private readonly deps: ObsidianSyncChangeSourceDeps) {}

  start(context: SyncChangeSourceContext): void {
    new SyncVaultEventHandler({ ...context, ...this.deps }).register();
  }
}
