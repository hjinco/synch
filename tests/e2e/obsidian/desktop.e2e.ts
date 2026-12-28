import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "e2e";
import { test } from "@e2e-dev/electron";
import { launchDesktop, openDesktopSettings } from "./desktop";
import { checkServerSettings } from "./server-settings";

test("Obsidian keeps the last valid server after an invalid URL and restart", async ({ electron, screen, app }) => {
  await launchDesktop(electron, screen);
  await openDesktopSettings(electron, screen);
  await checkServerSettings(screen, async () => {
    await app.restart();
    await openDesktopSettings(electron, screen);
  });
});

test("diagnostics stay opt-in across restart and preview a local archive without sharing it", async ({ electron, screen, app }) => {
  await launchDesktop(electron, screen);
  await openDesktopSettings(electron, screen);
  const open = screen.getByRole("button", "View logs");
  await open.tap();
  const modal = electron.locator(".synch-logs-modal");
  const toggle = electron.locator(".synch-logs-modal .checkbox-container");
  const recording = electron.locator(".synch-logs-modal .checkbox-container.is-enabled");
  await expect(modal.getByText("No logs")).toBeVisible();
  await expect(recording).not.toBeVisible();
  await toggle.tap();
  const enabled = modal.getByText("Recording enabled");
  await expect(enabled).toBeVisible();
  await enabled.tap();
  await expect(modal.getByText(/"startup": "recording-resumed"/)).toBeVisible();
  await app.restart();
  await openDesktopSettings(electron, screen);
  await open.tap();
  await expect(recording).toBeVisible();
  await expect(modal.getByText("Sync engine ready")).toBeVisible();
  await toggle.tap();
  await expect(recording).not.toBeVisible();
  expect(await screen.getByText(/Recording stopped but may resume/).isVisible()).toBe(false);
  await screen.getByPlaceholder("Search logs").fill("recording-resumed");
  await expect(enabled).toBeVisible();
  await expect(modal.getByText("Sync engine ready")).not.toBeVisible();
  await screen.getByRole("button", "Export…").tap();
  await expect(modal.getByText(/All sessions .*No paths or file contents/)).toBeVisible();
  await expect(screen.getByRole("button", "Save .synctrace")).toBeVisible();
  await screen.getByRole("button", "Clear logs").tap();
  await screen.getByRole("button", /Delete all local logs/).tap();
  await expect(modal.getByText("No logs")).toBeVisible();
  await expect(screen.getByRole("button", "Save .synctrace")).not.toBeVisible();
  await app.restart();
  await openDesktopSettings(electron, screen);
  await open.tap();
  await expect(modal.getByText("No logs")).toBeVisible();
  await expect(recording).not.toBeVisible();
});

test("Obsidian opens the same conflict comparison from a note and its file menu", async ({ electron, screen, app }) => {
  const vault = await launchDesktop(electron, screen, "conflict");
  await expect(screen.getByText("Smoke")).toBeVisible();
  // Trusting a new vault opens plugin settings in a separate window.
  const settings = await electron.window({ title: /Settings - SynchTest/ });
  await settings.close();
  const original = "Roadmap.md";
  const copy = "Roadmap.sync-conflict-20260424-001419.md";
  writeFileSync(join(vault, original), "# Roadmap\nPlan the release\n");
  writeFileSync(join(vault, copy), "# Roadmap\nReview mobile changes\n");

  const file = electron.locator(`.nav-file-title[data-path="${copy}"]`);
  const banner = electron.locator(".synch-conflict-banner");
  const modal = electron.locator(".synch-conflict-preview-modal");
  await file.tap();
  await expect(banner).toBeVisible();
  await app.screenshot("conflict-banner");
  await electron.keyboard.press("ControlOrMeta+E");
  await expect(electron.locator(".workspace-leaf.mod-active .markdown-reading-view")).toBeVisible();
  await expect(banner).toBeVisible();
  await screen.getByText("Open original").tap();
  await expect(banner).not.toBeVisible();
  await file.tap();
  await screen.getByText("Compare and merge").tap();
  await expect(modal).toBeVisible();
  await app.screenshot("comparison");
  await electron.keyboard.press("Escape");
  await expect(modal).not.toBeVisible();

  const box = await file.boundingBox();
  if (!box) throw new Error("Missing conflict file in explorer");
  await electron.mouse.move(box.x + 16, box.y + box.height / 2);
  await electron.mouse.down({ button: "right" });
  await electron.mouse.up({ button: "right" });
  const menuAction = electron.locator(".menu").getByText("Compare and merge");
  await expect(menuAction).toBeVisible();
  await app.screenshot("conflict-menu");
  await menuAction.tap();
  await expect(modal).toBeVisible();
  await screen.getByText("Keep both").tap();
  await screen.getByText("Apply merged result").tap();
  await expect(async () => {
    expect(existsSync(join(vault, copy))).toBe(false);
    expect(readFileSync(join(vault, original), "utf8")).toBe("# Roadmap\nPlan the release\nReview mobile changes\n");
  }).toPass({ timeout: 5000 });
  await expect(banner).not.toBeVisible();

  const orphan = "Lost.sync-conflict-20260424-001420.md";
  writeFileSync(join(vault, orphan), "Only surviving copy");
  await electron.locator(`.nav-file-title[data-path="${orphan}"]`).tap();
  await screen.getByText("Restore original").tap();
  await expect(modal).toBeVisible();
  await modal.getByText("Restore original").tap();
  await screen.getByRole("button", "Resolve").tap();
  await expect(async () => {
    expect(existsSync(join(vault, orphan))).toBe(false);
    expect(readFileSync(join(vault, "Lost.md"), "utf8")).toBe("Only surviving copy");
  }).toPass({ timeout: 5000 });
});
