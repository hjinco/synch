import { createSyncAccess } from "@synch/sync-client/access";
import type { Plugin } from "obsidian";

import { desktopFiles } from "./native-files";
import { getSyncMemoryBudget } from "./device-memory";
import { defaultHttpClient } from "./http";
import {
  createSyncRuntime,
  type SyncRuntime,
  type SyncRuntimeDeps,
} from "@synch/sync-runtime";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { ObsidianVaultConfigSource } from "./vault-config-source";
import type { VaultEventReadiness } from "./startup-vault-changes";
import { ObsidianSyncChangeSource } from "./change-source";

export type ObsidianSyncRuntimeDeps = Omit<
  SyncRuntimeDeps,
  | "nativeFiles"
  | "vaultAdapter"
  | "vaultConfigSource"
  | "authorizedRequests"
  | "changeSource"
  | "getConfigDir"
  | "createWebSocket"
> & {
  invalidateSyncToken: () => void;
  plugin: Plugin;
  vaultEvents: VaultEventReadiness;
};

export function createObsidianSyncRuntime(
  deps: ObsidianSyncRuntimeDeps,
): SyncRuntime {
  const { plugin, vaultEvents, invalidateSyncToken, getApiBaseUrl, getSyncToken, ...runtime } = deps;
  const vaultAdapter = new ObsidianSyncVaultAdapter(
    plugin,
    () => deps.getSyncFileRules(),
  );
  const vaultConfigSource = new ObsidianVaultConfigSource(
    plugin,
    () => deps.getVaultConfigSyncRules(),
  );

  return createSyncRuntime({
    ...runtime,
    nativeFiles: desktopFiles(plugin),
    maxBytesInFlight: deps.maxBytesInFlight ?? getSyncMemoryBudget(),
    vaultAdapter,
    vaultConfigSource,
    ...createSyncAccess({
      httpClient: defaultHttpClient,
      getApiBaseUrl,
      getSyncToken,
      invalidateSyncToken,
    }),
    getConfigDir: () => plugin.app.vault.configDir,
    createWebSocket: (url, protocols) => new WebSocket(url, protocols),
    changeSource: new ObsidianSyncChangeSource({
      plugin,
      vaultAdapter,
      readiness: vaultEvents,
    }),
  });
}
