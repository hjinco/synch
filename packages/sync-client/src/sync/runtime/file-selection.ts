import { copyPathRules } from "@synch/sync-engine/rules";
import type { SyncEngineContract, VaultPathPolicyRules } from "@synch/sync-engine";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { foldVaultPath } from "../vault/path-aliases";
import type { SyncRuntimeDeps } from "./contracts";

export class FileSelection {
  private current = 0;
  private scanned = 0;
  private rules?: VaultPathPolicyRules;
  private excludedPrefixes: string[] = [];

  constructor(
    private readonly deps: Pick<SyncRuntimeDeps, "getSyncFileRules" | "getVaultConfigSyncRules" | "getConfigDir">,
    private readonly engine: Pick<SyncEngineContract, "updateRules" | "selectPath">,
  ) {}

  get version() { return this.current; }
  invalidate() { this.current++; this.rules = undefined; }

  // Hosts can edit settings in place during a transfer. Keep a value snapshot
  // so a backend that copies its inputs sees changes without resending every rule.
  private refreshRules() {
    const fileRules = this.deps.getSyncFileRules();
    const vaultConfigRules = this.deps.getVaultConfigSyncRules();
    const configDir = this.deps.getConfigDir();
    const previous = this.rules;
    if (previous && previous.configDir === configDir && sameSettings(previous.fileRules, fileRules) &&
        sameSettings(previous.vaultConfigRules, vaultConfigRules)) return;

    const rules = copyPathRules({ configDir, fileRules, vaultConfigRules });
    this.engine.updateRules(rules);
    this.rules = rules;
    this.excludedPrefixes = rules.fileRules.excludedFolders.map(folder => foldVaultPath(folder) + "/");
  }

  select(path: string, deleted = false) {
    this.refreshRules();
    return this.engine.selectPath(path, deleted);
  }

  includes(path: string) {
    return this.select(path).included;
  }

  // Recheck config switches during preparation and again immediately before commit.
  excludesUpload(path: string, supportsDeferredFiles: boolean) {
    const policy = this.select(path);
    return policy.managedConfig ? !policy.included : supportsDeferredFiles && policy.excludedByDevice;
  }

  // Only ambiguous folder names need a storage lookup. Case-sensitive
  // volumes can legitimately contain both the included and excluded names.
  isExcludedAlias(path: string, resolve?: (path: string) => Promise<string>): boolean | Promise<boolean> {
    if (!resolve) return false;
    this.refreshRules();
    if (!this.excludedPrefixes.length) return false;
    const folded = foldVaultPath(path);
    if (!this.excludedPrefixes.some(prefix => folded.startsWith(prefix))) return false;
    if (!this.includes(path)) return true;
    return resolve(path).then(stored => !this.includes(stored));
  }

  async scan<T>(work: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const rules = captureDeviceFileRulesVersion(() => this.current);
    const result = await work(rules.assertCurrent);
    this.scanned = rules.version;
    return result;
  }

  async ensureScanned(reconcile: () => Promise<unknown>): Promise<void> {
    if (this.scanned === this.current) return;
    await reconcile();
    this.assertScanned();
  }

  assertScanned(): void {
    if (this.scanned !== this.current) throw new DeviceFileRulesChangedError();
  }
}

function sameSettings<T extends object>(previous: T, current: T): boolean {
  for (const key in previous) {
    const a = previous[key];
    const b = current[key];
    if (a === b) continue;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.some((value, i) => value !== b[i])) {
      return false;
    }
  }
  return true;
}
