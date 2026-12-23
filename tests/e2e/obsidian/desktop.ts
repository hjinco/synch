import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Screen } from "@e2e-dev/core";
import type { Electron } from "@e2e-dev/electron";
import { expect } from "e2e";
import { createVault, type VaultMode } from "./vault";

export async function launchDesktop(
  electron: Electron,
  screen: Screen,
  mode: VaultMode = "settings",
) {
  const profile = electron.userDataDir;
  const vault = createVault(profile, mode);
  writeFileSync(
    join(profile, "obsidian.json"),
    JSON.stringify({
      vaults: { fe031ce003b1c132: { path: vault, ts: Date.now(), open: true } },
      updateDisabled: true,
    }),
  );
  await electron.launch({ env: { HOME: profile } });
  await expect(electron).toHaveTitle(/SynchTest/);
  await screen.getByRole("button", "Trust author and enable plugins").tap();
  return vault;
}

export async function openDesktopSettings(electron: Electron, screen: Screen) {
  await expect(screen.getByText("Smoke")).toBeVisible();
  const settings = await electron.waitForWindow(() =>
    electron.locator(".clickable-icon:has(svg.lucide-settings)").tap(),
  );
  await expect(electron).toHaveTitle(/Settings - SynchTest/);
  // The sidebar entry precedes the installed plugins list on first launch.
  await screen.getByText("Synchrun").first().tap();
  return settings;
}
