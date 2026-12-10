import { vaultPlatform, type VaultPlatform } from "./vault";
import { localStateErrors } from "../errors";
import type { SyncContentRuntime } from "../content/runtime";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { socketIO, type SessionClient } from "./connection";
import type { SyncChangeSourceContext, SyncEngineDeps } from "./platform";

// Stable resources supplied once. Rust selects the store and socket for each operation.
export interface RuntimeHost extends ReturnType<typeof socketIO> {
  staleLocal: typeof localStateErrors.staleLocal;
  isStaleLocal: typeof localStateErrors.isStaleLocal;
  app: SyncEngineDeps;
  intervalMs(): number;
  canSync(): boolean;
  defer(): boolean;
  vault: VaultPlatform;
  resolvePath?: (path: string) => Promise<string>;
  rules(): string;
  scanning(active: boolean): void;
  changed(): Error;
  registerVaultEvents(handleLocalChange: SyncChangeSourceContext["handleLocalChange"], isOpen: () => boolean): void;
  release(): Promise<void>;
  debounce?: number;
  retryBase?: number;
  retryMax?: number;
  base?: number;
  max?: number;
}

export function createRuntimeHost(
  deps: SyncEngineDeps,
  content: SyncContentRuntime,
  client: SessionClient,
  release: RuntimeHost["release"],
): RuntimeHost {
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const { vaultAdapter } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath = vaultAdapter.resolvePath?.bind(vaultAdapter) ??
    (lookupFile && (async (path: string) => (await lookupFile(path))?.path ?? path));
  const vault = vaultPlatform(deps, content);
  return {
    app: deps,
    intervalMs: () => deps.getSyncIntervalMs?.() ?? 0,
    canSync: () => deps.canSync?.() ?? deps.hasActiveRemoteVaultSession(),
    defer: () => deps.shouldDeferSyncWork?.() ?? false,
    ...localStateErrors,
    ...socketIO(deps, client),
    vault,
    resolvePath,
    rules,
    scanning: active => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    registerVaultEvents(handleLocalChange, isOpen) {
      deps.changeSource.start({
        handleLocalChange,
        hasActiveRemoteVaultSession: () => isOpen() && deps.hasActiveRemoteVaultSession(),
        onError(error, event) {
          if (event) deps.diagnostics.record({
            type: "file_sync_failed", direction: "local", ...event, reason: "queue_failed",
          });
          void deps.onSyncError(error, "sync_event_handling");
        },
      });
    },
    release,
  };
}
