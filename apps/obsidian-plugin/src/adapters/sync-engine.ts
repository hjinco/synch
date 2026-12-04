import type { Plugin } from "obsidian";

import { desktopFiles } from "./native-files";
import { getSyncMemoryBudget } from "./device-memory";
import { defaultHttpClient } from "./http";
import {
  SyncEngine,
  type SyncEngineDeps,
} from "@synch/sync-client/engine";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { ObsidianVaultConfigSource } from "./vault-config-source";
import type { VaultEventReadiness } from "./startup-vault-changes";
import { ObsidianSyncChangeSource } from "./change-source";

export type ObsidianSyncEngineDeps = Omit<
  SyncEngineDeps,
  | "nativeFiles"
  | "vaultAdapter"
  | "vaultConfigSource"
  | "httpClient"
  | "changeSource"
  | "getConfigDir"
  | "createWebSocket"
> & {
  plugin: Plugin;
  vaultEvents: VaultEventReadiness;
};

export function createObsidianSyncEngine(
  deps: ObsidianSyncEngineDeps,
): SyncEngine {
  const vaultAdapter = new ObsidianSyncVaultAdapter(
    deps.plugin,
    () => deps.getSyncFileRules(),
  );
  const vaultConfigSource = new ObsidianVaultConfigSource(
    deps.plugin,
    () => deps.getVaultConfigSyncRules(),
  );

  return new SyncEngine({
    ...deps,
    nativeFiles: desktopFiles(deps.plugin),
    maxBytesInFlight: deps.maxBytesInFlight ?? getSyncMemoryBudget(),
    vaultAdapter,
    vaultConfigSource,
    httpClient: defaultHttpClient,
    getConfigDir: () => deps.plugin.app.vault.configDir,
    createWebSocket: (url, protocols) => new WebSocket(url, protocols),
    changeSource: new ObsidianSyncChangeSource({
      plugin: deps.plugin,
      vaultAdapter,
      readiness: deps.vaultEvents,
    }),
  });
}
