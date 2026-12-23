import { electron } from "@e2e-dev/electron";
import { defineConfig } from "e2e";

export default defineConfig({
  tests: "desktop.e2e.ts",
  output: ".e2e/desktop",
  workers: 1,
  retries: 0,
  targets: [
    {
      name: "desktop",
      engine: electron({
        executablePath:
          process.env.OBSIDIAN_EXECUTABLE ?? "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
      }),
      app: { launchArguments: ["--lang=en-US", "--use-mock-keychain"] },
    },
  ],
});
