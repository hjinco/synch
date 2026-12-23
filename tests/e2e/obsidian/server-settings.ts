import type { Screen } from "@e2e-dev/core";
import type { Device } from "@e2e-dev/mobile";
import { expect } from "e2e";

const endpoint = "http://127.0.0.1:18787";

export async function checkServerSettings(
  screen: Screen,
  reopen: () => Promise<void>,
  device?: Device,
) {
  await expect(screen.getByText("Sign in on this device")).toBeVisible();
  const server = device
    ? screen.getByRole("textbox")
    : screen.getByPlaceholder("https://sync.example.com");
  await expect(server).toHaveValue("http://127.0.0.1:8787");

  async function save(value: string) {
    await server.fill(value);
    await device?.dismissKeyboard();
    await screen.getByRole("button", "Save").tap();
  }

  await save(endpoint + "/");
  await expect(screen.getByText("Server URL saved.")).toBeVisible();
  await expect(server).toHaveValue(endpoint);

  await save("ftp://127.0.0.1:18787");
  await expect(screen.getByText(/Server settings could not be saved/)).toBeVisible();
  await reopen();
  await expect(server).toHaveValue(endpoint);
}
