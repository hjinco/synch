import { execFileSync } from "node:child_process";
import type { App, Screen } from "@e2e-dev/core";
import type { Device } from "@e2e-dev/mobile";
import { expect } from "e2e";
import { createVault, vaultName, type VaultMode } from "./vault";

export async function openAndroidSettings(screen: Screen, device: Device, firstLaunch = false) {
  const installed = screen.getByText("Installed plugins");
  // The drawer is briefly visible while Obsidian opens the plugin list.
  if (firstLaunch) await installed.waitFor({ state: "visible", timeout: 6_000 }).catch(() => {});
  if (await installed.isVisible()) {
    await device.back();
  } else {
    await screen.getByRole("button", "Expand").tap();
    // The Android WebView can display the note title without exposing it
    // in the accessibility tree. The drawer always identifies its vault.
    await expect(screen.getByRole("group", vaultName)).toBeVisible();
    // Obsidian 1.15.1 exposes no accessibility label for the Pixel 6 drawer gear.
    await screen.tapAt({ x: "75%", y: "95%" });
    // The header can appear before the list is ready for scroll gestures.
    await expect(screen.getByText("General").first()).toBeVisible();
  }
  await expect(screen.getByText("Settings")).toBeVisible();
  const plugin = screen.getByText("Synchrun");
  await screen.scrollUntilVisible(plugin);
  await plugin.tap();
}

export async function launchAndroid(app: App, screen: Screen, device: Device, mode: VaultMode = "settings") {
  const temp = process.env.SYNCH_ANDROID_TEMP;
  if (!temp) throw new Error("Launch the disposable emulator with android.sh");
  execFileSync("adb", ["push", createVault(temp, mode), "/sdcard/Documents/"], { stdio: "pipe" });

  await app.open();
  await screen.getByText("Use my existing vault").tap();
  await screen.getByText("On this device").tap();
  await screen.getByText("Choose folder").tap();
  await screen.getByText(vaultName).tap();
  await screen.getByText(/^Use this folder$/i).tap();
  await screen.getByText(/^Allow$/i).tap();
  // The trust sheet is exposed before the workspace and settings are ready.
  const trust = screen.getByRole("button", "Trust author and enable plugins");
  await expect(trust).toBeVisible();
  await expect(screen.getByText("Loading workspace...")).not.toBeVisible();
  await expect(async () => {
    // On slower launches the sheet can close between the visibility
    // check and tap. Keep that tap shorter than the outer retry window.
    if (await trust.isVisible()) await trust.tap({ timeout: 2_000 });
    await expect(trust).not.toBeVisible({ timeout: 4_000 });
  }).toPass({ timeout: 15_000 });
  await openAndroidSettings(screen, device, true);
}
