import { createSyncAccess, type SyncRequestDeps } from "@synch/sync-client/access";
import { Platform, type Plugin } from "obsidian";

import { confirmDeployment, readDeployment, type Protocol } from "./deployment-store";
import { getSyncMemoryBudget } from "./device-memory";
import { defaultHttpClient, type HttpClient } from "./http";
import {
  SyncRuntime,
  type SyncRuntimeDeps,
} from "@synch/sync-runtime";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { ObsidianVaultConfigSource } from "./vault-config-source";
import type { VaultEventReadiness } from "./startup-vault-changes";
import { SyncVaultEventHandler } from "./vault-event-handler";

export interface ObsidianSyncTransport {
  httpClient: HttpClient;
  createWebSocket: SyncRuntimeDeps["connection"]["createWebSocket"];
}

export const defaultSyncTransport: ObsidianSyncTransport = {
  httpClient: defaultHttpClient,
  createWebSocket: (url, protocols) => new WebSocket(url, protocols),
};

export interface ObsidianSyncConfig {
  access: Omit<SyncRequestDeps, "httpClient">;
  rules: SyncRuntimeDeps["rules"];
  session: Omit<SyncRuntimeDeps["session"], "canSync" | "isOffline">;
  transport?: ObsidianSyncTransport;
  shouldRemoveEmptyFolders?: () => boolean;
}

interface ObsidianSyncRuntimeDeps extends ObsidianSyncConfig {
  plugin: Plugin;
  session: SyncRuntimeDeps["session"];
  vaultEvents: VaultEventReadiness;
  onServerConfirmed: (base: string, protocol: Protocol) => void;
  trace?: SyncRuntimeDeps["trace"];
  events: SyncRuntimeDeps["events"];
  presence?: SyncRuntimeDeps["presence"];
  resources?: SyncRuntimeDeps["resources"];
}

export function createObsidianSyncRuntime(deps: ObsidianSyncRuntimeDeps): SyncRuntime {
  const { plugin, vaultEvents, access, rules, transport = defaultSyncTransport } = deps;
  const vaultConfigSource = new ObsidianVaultConfigSource(plugin, () => rules.getVaultConfigSyncRules());
  const vaultAdapter = new ObsidianSyncVaultAdapter(
    plugin,
    () => rules.getSyncFileRules(),
    () => vaultEvents.activeConnection,
    path => vaultConfigSource.isSyncablePath(path),
    deps.shouldRemoveEmptyFolders,
  );

  return new SyncRuntime({
    access: createSyncAccess({
      httpClient: transport.httpClient,
      getApiBaseUrl: () => access.getApiBaseUrl(),
      getSyncToken: () => access.getSyncToken(),
      invalidateSyncToken: () => access.invalidateSyncToken(),
    }),
    connection: {
      async confirmDeployment(base, observed) {
        const stored = await confirmDeployment(base, observed);
        if (stored === observed) deps.onServerConfirmed(base, stored);
        return stored;
      },
      readDeployment,
      clientInfo: { type: "obsidian-plugin", version: plugin.manifest.version },
      createWebSocket: transport.createWebSocket?.bind(transport),
    },
    resources: {
      contentRuntime: deps.resources?.contentRuntime,
      adaptiveProfile: Platform.isMobile ? "mobile" : "desktop",
      maxBytesInFlight: deps.resources?.maxBytesInFlight ?? getSyncMemoryBudget(),
    },
    vault: {
      vaultAdapter,
      vaultConfigSource,
      getConfigDir: () => plugin.app.vault.configDir,
      changeSource: {
        start(context) {
          new SyncVaultEventHandler({ ...context, plugin, vaultAdapter, readiness: vaultEvents }).register();
        },
      },
    },
    rules,
    session: deps.session,
    trace: deps.trace,
    events: deps.events,
    presence: deps.presence,
  });
}
