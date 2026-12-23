import { test } from "@e2e-dev/mobile";
import { launchAndroid, openAndroidSettings } from "./android";
import { checkServerSettings } from "./server-settings";

test("Obsidian keeps the last valid server after an invalid URL and restart", async ({
  app,
  screen,
  device,
}) => {
  await launchAndroid(app, screen, device);
  await checkServerSettings(
    screen,
    async () => {
      await app.restart();
      await openAndroidSettings(screen, device);
    },
    device,
  );
});
