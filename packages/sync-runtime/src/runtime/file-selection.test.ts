import { DEFAULT_SYNC_FILE_RULES } from "../rules/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/vault-config-rules";
import { expect, it } from "vitest";
import { FileSelection } from "./file-selection";

it("requires a fresh scan when rules change during reconciliation", async () => {
  const selection = new FileSelection({
    getConfigDir: () => ".obsidian",
    getSyncFileRules: () => DEFAULT_SYNC_FILE_RULES,
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
  });
  selection.invalidate();
  await expect(selection.ensureScanned(() => selection.scan(async () => {
    selection.invalidate();
  }))).rejects.toThrow("Device file rules changed");
  await selection.ensureScanned(() => selection.scan(async check => check()));
  selection.assertScanned();
  await selection.ensureScanned(async () => { throw new Error("redundant scan"); });
});
