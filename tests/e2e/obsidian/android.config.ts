import { mobile } from "@e2e-dev/mobile";
import { defineConfig } from "e2e";

const device = process.env.ANDROID_SERIAL;
if (!process.env.SYNCH_ANDROID_TEMP || !device || !/^emulator-\d+$/.test(device)) {
  throw new Error("Launch the disposable emulator with pnpm test:e2e:obsidian:android");
}

export default defineConfig({
  tests: "android.e2e.ts",
  output: ".e2e/android",
  retries: 0,
  workers: 1,
  timeout: 180_000,
  actionTimeout: 15_000,
  assertionTimeout: 12_000,
  targets: [
    {
      name: "android",
      engine: mobile({ platform: "android", device }),
      app: { bundleId: "md.obsidian" },
    },
  ],
});
