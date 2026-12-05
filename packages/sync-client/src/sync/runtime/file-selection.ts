import { SyncEngine } from "@synch/sync-engine";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { foldVaultPath } from "../vault/path-aliases";
import type { SyncRuntimeDeps } from "./contracts";

export class FileSelection {
  private current = 0;
  private scanned = 0;
  private folders?: { source: string[]; prefixes: string[] };

  constructor(
    private readonly deps: Pick<SyncRuntimeDeps, "getSyncFileRules" | "getVaultConfigSyncRules" | "getConfigDir">,
    private readonly engine = new SyncEngine(),
  ) {}

  get version() { return this.current; }
  invalidate() { this.current++; this.folders = undefined; }

  // Hosts can replace their settings while a transfer is in flight.
  currentEngine(): SyncEngine {
    this.engine.updateRules({
      fileRules: this.deps.getSyncFileRules(),
      vaultConfigRules: this.deps.getVaultConfigSyncRules(),
      configDir: this.deps.getConfigDir(),
    });
    return this.engine;
  }

  includes(path: string) {
    return this.currentEngine().includes(path);
  }

  // Only ambiguous folder names need a storage lookup. Case-sensitive
  // volumes can legitimately contain both the included and excluded names.
  isExcludedAlias(path: string, resolve?: (path: string) => Promise<string>): boolean | Promise<boolean> {
    if (!resolve) return false;
    const { excludedFolders } = this.deps.getSyncFileRules();
    if (!excludedFolders.length) return false;
    if (this.folders?.source !== excludedFolders) {
      this.folders = {
        source: excludedFolders,
        prefixes: excludedFolders.map(folder => foldVaultPath(folder) + "/"),
      };
    }
    const folded = foldVaultPath(path);
    if (!this.folders.prefixes.some(prefix => folded.startsWith(prefix))) return false;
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
