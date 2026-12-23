import { test } from "@e2e-dev/electron";
import { launchDesktop, openDesktopSettings } from "./desktop";
import { checkServerSettings } from "./server-settings";

test("Obsidian keeps the last valid server after an invalid URL and restart", async ({
  electron,
  screen,
  app,
}) => {
  await launchDesktop(electron, screen);
  await openDesktopSettings(electron, screen);
  await checkServerSettings(screen, async () => {
    await app.restart();
    await openDesktopSettings(electron, screen);
  });
});
