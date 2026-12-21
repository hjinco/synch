import { createSyncAccess } from "@synch/sync-client/access";
import { Platform, type Plugin } from "obsidian";

import { confirmDeployment, readDeployment, type Protocol } from "./deployment-store";
import { getSyncMemoryBudget } from "./device-memory";
import { defaultHttpClient } from "./http";
import {
  SyncRuntime,
  type SyncRuntimeDeps,
} from "@synch/sync-runtime";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { ObsidianVaultConfigSource } from "./vault-config-source";
import type { VaultEventReadiness } from "./startup-vault-changes";
import { ObsidianSyncChangeSource } from "./change-source";

export type ObsidianSyncRuntimeDeps = Omit<
  SyncRuntimeDeps,
  | "adaptiveProfile"
  | "clientInfo"
  | "confirmDeployment"
  | "readDeployment"
  | "vaultAdapter"
  | "vaultConfigSource"
  | "authorizedRequests"
  | "changeSource"
  | "getConfigDir"
  | "createWebSocket"
> & {
  onServerConfirmed: (base: string, protocol: Protocol) => void;
  invalidateSyncToken: () => void;
  plugin: Plugin;
  vaultEvents: VaultEventReadiness;
};

export function createObsidianSyncRuntime(
  deps: ObsidianSyncRuntimeDeps,
): SyncRuntime {
  const { plugin, vaultEvents, onServerConfirmed, invalidateSyncToken, getApiBaseUrl, getSyncToken, ...runtime } = deps;
  const vaultConfigSource = new ObsidianVaultConfigSource(
    plugin,
    deps.getVaultConfigSyncRules,
  );
  const vaultAdapter = new ObsidianSyncVaultAdapter(
    plugin,
    deps.getSyncFileRules,
    () => vaultEvents.activeConnection,
    path => vaultConfigSource.isSyncablePath(path),
  );

  return new SyncRuntime({
    ...runtime,
    async confirmDeployment(base, observed) {
      const stored = await confirmDeployment(base, observed);
      if (stored === observed) onServerConfirmed(base, stored);
      return stored;
    },
    readDeployment,
    clientInfo: {
      type: "obsidian-plugin", version: plugin.manifest.version,
    },
    adaptiveProfile: Platform.isMobile ? "mobile" : "desktop",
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
