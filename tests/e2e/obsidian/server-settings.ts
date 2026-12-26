import { execFileSync } from "node:child_process";
import { startServer } from "@synch/sync-testkit/server";
import type { Screen } from "@e2e-dev/core";
import type { Device } from "@e2e-dev/mobile";
import { expect } from "e2e";

export async function checkServerSettings(screen: Screen, reopen: () => Promise<void>, device?: Device) {
  await expect(screen.getByText("Sign in on this device")).toBeVisible();
  const server = device ? screen.getByRole("textbox") : screen.getByPlaceholder("https://sync.example.com");
  await expect(server).toHaveValue("http://127.0.0.1:8787");

  async function save(value: string) {
    await server.fill(value);
    await device?.dismissKeyboard();
    await screen.getByRole("button", "Save").tap();
  }

  // Saving a custom origin probes the server before persisting the URL.
  const api = await startServer("self-host");
  try {
    const endpoint = api.baseUrl;
    if (device) {
      if (!process.env.SYNCH_ANDROID_TEMP) throw new Error("Use the disposable Android emulator");
      const port = "tcp:" + new URL(endpoint).port;
      execFileSync("adb", ["reverse", port, port]);
    }
    await save(endpoint + "/");
    await expect(screen.getByText("Server URL saved.")).toBeVisible();
    await expect(server).toHaveValue(endpoint);

    await save(endpoint.replace("http:", "ftp:"));
    await expect(screen.getByText(/Server settings could not be saved/)).toBeVisible();
    await reopen();
    await expect(server).toHaveValue(endpoint);
  } finally {
    await api.close();
  }
}
