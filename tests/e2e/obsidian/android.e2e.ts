import { expect } from "e2e";
import { test } from "@e2e-dev/mobile";
import { launchAndroid, openAndroidSettings } from "./android";
import { checkServerSettings } from "./server-settings";

test("Obsidian keeps the last valid server after an invalid URL and restart", async ({ app, screen, device }) => {
  await launchAndroid(app, screen, device);
  await checkServerSettings(screen, async () => {
    await app.restart();
    await openAndroidSettings(screen, device);
  }, device);
  const diagnostics = screen.getByRole("button", "View logs");
  await screen.scrollUntilVisible(diagnostics);
  await diagnostics.tap();
  await expect(screen.getByText("Sync logs")).toBeVisible();
  await expect(screen.getByText("No logs")).toBeVisible();
  await expect(screen.getByRole("button", "Clear logs")).toBeVisible();
  // Android also exposes the settings toggles behind the modal.
  await screen.getByRole("checkbox").last().tap();
  await expect(screen.getByRole("group", /Recording enabled/)).toBeVisible();
});
