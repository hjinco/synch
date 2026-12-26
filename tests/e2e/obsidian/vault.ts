import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const vaultName = "SynchTest";

export type VaultMode = "settings" | "sync" | "conflict";

export function createVault(parent: string, mode: VaultMode): string {
  const vault = join(parent, vaultName);
  mkdirSync(vault);
  const config = join(vault, ".obsidian");
  const plugin = join(config, "plugins", "synch");
  mkdirSync(plugin, { recursive: true });
  // Native context menus are outside the Electron test window.
  if (mode === "conflict") writeFileSync(join(config, "app.json"), JSON.stringify({ nativeMenus: false }));
  for (const name of ["main.js", "manifest.json", "styles.css"]) {
    copyFileSync(new URL(`../../../apps/obsidian-plugin/dist/${name}`, import.meta.url), join(plugin, name));
  }
  writeFileSync(join(vault, "Smoke.md"), "Synchrun smoke test\n");
  if (mode === "sync") {
    const temp = process.env.SYNCH_ANDROID_TEMP;
    const baseUrl = process.env.SYNCH_TEST_API;
    if (!temp || !baseUrl) throw new Error("Missing sync server fixture");
    const login = join(config, "plugins", "test-login");
    mkdirSync(login);
    copyFileSync(join(temp, "account.js"), join(login, "main.js"));
    writeFileSync(join(login, "manifest.json"), JSON.stringify({
      id: "test-login", name: "Test login", version: "1.0.0", minAppVersion: "1.13.0",
      description: "Local test account", author: "Synch", isDesktopOnly: false,
    }));
    writeFileSync(join(login, "data.json"), JSON.stringify({ baseUrl, email: process.env.SYNCH_TEST_EMAIL }));
    writeFileSync(join(plugin, "data.json"), JSON.stringify({ settings: { apiBaseUrl: baseUrl } }));
  }
  writeFileSync(join(config, "community-plugins.json"), JSON.stringify([mode === "sync" ? "test-login" : "synch"]));
  return vault;
}
