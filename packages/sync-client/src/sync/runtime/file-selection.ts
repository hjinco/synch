import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { decideVaultPathSync, type VaultPathPolicyRules } from "../rules/vault-path-policy";
import type { SyncEngineDeps } from "./contracts";

export class FileSelection {
  private current = 0;
  private scanned = 0;

  constructor(private readonly deps: Pick<SyncEngineDeps, "getSyncFileRules" | "getVaultConfigSyncRules" | "getConfigDir">) {}

  get version() { return this.current; }
  invalidate() { this.current++; }

  rules(): VaultPathPolicyRules {
    return {
      fileRules: this.deps.getSyncFileRules(),
      vaultConfigRules: this.deps.getVaultConfigSyncRules(),
      configDir: this.deps.getConfigDir(),
    };
  }

  includes(path: string) {
    return decideVaultPathSync(path, this.rules()).kind === "sync";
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
