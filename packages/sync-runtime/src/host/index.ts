import { vaultPlatform, type VaultPlatform } from "./vault";
import { localStateErrors } from "../errors";
import type { SyncContentRuntime } from "../content/runtime";
import type { SyncFileRules, VaultConfigSyncRules } from "../rules/types";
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
  registerVaultEvents(
    handleLocalChange: SyncChangeSourceContext["handleLocalChange"],
    isOpen: () => boolean,
  ): void;
  release(): Promise<void>;
}

export function createRuntimeHost(
  deps: SyncEngineDeps,
  content: SyncContentRuntime,
  client: SessionClient,
  release: RuntimeHost["release"],
): RuntimeHost {
  // The plugin replaces settings on change. Other hosts may mutate a folder
  // list in place, so only reuse JSON under an explicit snapshot contract.
  let previous:
    | {
        fileRules: SyncFileRules;
        vaultConfigRules: VaultConfigSyncRules;
        configDir: string;
        json: string;
      }
    | undefined;
  function rules() {
    const fileRules = deps.getSyncFileRules();
    const vaultConfigRules = deps.getVaultConfigSyncRules();
    const configDir = deps.getConfigDir();
    if (
      previous &&
      previous.fileRules === fileRules &&
      previous.vaultConfigRules === vaultConfigRules &&
      previous.configDir === configDir
    ) {
      return previous.json;
    }
    const json = JSON.stringify({ fileRules, vaultConfigRules, configDir });
    if (deps.immutableRuleSnapshots) previous = { fileRules, vaultConfigRules, configDir, json };
    return json;
  }
  const { vaultAdapter } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath =
    vaultAdapter.resolvePath?.bind(vaultAdapter) ??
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
    scanning: (active) => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    registerVaultEvents(handleLocalChange, isOpen) {
      deps.changeSource.start({
        handleLocalChange,
        hasActiveRemoteVaultSession: () => isOpen() && deps.hasActiveRemoteVaultSession(),
        onError(error, event) {
          if (event)
            deps.diagnostics.record({
              type: "file_sync_failed",
              direction: "local",
              ...event,
              reason: "queue_failed",
            });
          void deps.onSyncError(error, "sync_event_handling");
        },
      });
    },
    release,
  };
}
