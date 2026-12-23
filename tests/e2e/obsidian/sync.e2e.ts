import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { launch, type Screen } from "@e2e-dev/core";
import { test } from "@e2e-dev/electron";
import { mobile, type Device } from "@e2e-dev/mobile/engine";
import { expect } from "e2e";
import type { App } from "obsidian";
import { launchAndroid } from "./android";
import { launchDesktop, openDesktopSettings } from "./desktop";
import { vaultName } from "./vault";

declare const window: Window & { app: App };
const syncWait = { timeout: 60_000 };
const mobileVault = `/sdcard/Documents/${vaultName}`;

function mobileFile(path: string) {
  // Quote paths for the device shell. Keep binary data intact and let adb errors fail the test.
  const file = `'${mobileVault}/${path.replaceAll("'", "'\\''")}'`;
  return execFileSync("adb", ["shell", "-T", `cat ${file}`], { stdio: "pipe" });
}

function mobileNotes() {
  const files = execFileSync(
    "adb",
    ["shell", "-T", `cd '${mobileVault}' && find . -type f -name '*.md'`],
    {
      encoding: "utf8",
    },
  );
  return files
    .trim()
    .split("\n")
    .map((path) => path.slice(2))
    .filter((path) => !path.startsWith("."))
    .sort();
}

async function connectVault(screen: Screen, device?: Device) {
  const connect = screen.getByRole("button", "Connect vault");
  await connect.tap();
  // The test server has one personal vault named with a random UUID.
  await screen.getByRole("button", /^[0-9a-f-]{36}$/).tap();
  const password = device
    ? screen.getByRole("textbox")
    : screen.getByPlaceholder("Enter vault password");
  if (!device) {
    await test.step("Reject an incorrect vault password and allow retry", async () => {
      await password.fill("incorrect e2e vault password");
      await connect.last().tap();
      await expect(screen.getByRole("alert")).toHaveText(/Unable to unlock vault.*password/);
      await expect(screen.getByRole("button", "Stop sync")).not.toBeVisible();
    });
  }
  await password.fill("sync e2e vault password");
  await device?.dismissKeyboard();
  await connect.last().tap();
  await expect(screen.getByRole("button", "Stop sync")).toBeVisible();
}

test("desktop and Android sync a shared vault across edits and restarts", async ({
  electron,
  screen,
}) => {
  const serial = process.env.ANDROID_SERIAL;
  if (!serial || !/^emulator-\d+$/.test(serial)) throw new Error("Missing disposable emulator");
  const vault = await launchDesktop(electron, screen, "sync");
  const settings = await openDesktopSettings(electron, screen);
  await connectVault(screen);
  await settings.close();
  const desktop = electron.activeWindow();

  await using host = await launch(mobile({ platform: "android", device: serial }), {
    app: { bundleId: "md.obsidian" },
    timeout: 30_000,
  });
  const android = await host.newSession();
  await launchAndroid(android.app, android.screen, android.device, "sync");
  await connectVault(android.screen, android.device);

  const original = "Roundtrip.md";
  const edited = "From desktop and Android";
  await test.step("Create on desktop and edit in the Android editor", async () => {
    await desktop.evaluate(async (path) => {
      await window.app.vault.create(path, "From desktop");
    }, original);
    await expect(screen.getByText("Roundtrip")).toBeVisible();
    const mobileText = () => mobileFile(original).toString();
    await expect.poll(mobileText, syncWait).toBe("From desktop");

    await android.device.back();
    await android.device.back();
    await android.device.openLink(`obsidian://open?vault=${vaultName}&file=Roundtrip`);
    await android.screen.getByRole("textbox", "From desktop").tap();
    execFileSync("adb", ["shell", "input", "keyevent", "KEYCODE_MOVE_END"]);
    execFileSync("adb", ["shell", "input", "text", "%sand%sAndroid"]);

    await expect.poll(mobileText).toBe(edited);
    await expect.poll(() => readFileSync(join(vault, original), "utf8"), syncWait).toBe(edited);
    expect(mobileText()).toBe(edited);
  });

  const moved = "Archive/회의 기록.md";
  await test.step("Move and rename the edited note without leaving a duplicate", async () => {
    await desktop.evaluate(
      async ({ original, moved }) => {
        const { vault, fileManager } = window.app;
        const note = vault.getFileByPath(original);
        if (!note) throw new Error(`Missing ${original}`);
        await vault.createFolder("Archive");
        await fileManager.renameFile(note, moved);
      },
      { original, moved },
    );
    await expect.poll(mobileNotes, syncWait).toEqual([moved, "Smoke.md"]);
    await expect.poll(() => mobileFile(moved).toString(), syncWait).toBe(edited);
  });

  const replacement = "# 새 회의 기록\n\n- [ ] 새 안건 📝\n";
  await test.step("Delete the note and reuse its path with new contents", async () => {
    await desktop.evaluate(async (path) => {
      const { vault, fileManager } = window.app;
      const note = vault.getFileByPath(path);
      if (!note) throw new Error(`Missing ${path}`);
      await fileManager.trashFile(note);
    }, moved);
    await expect.poll(mobileNotes, syncWait).toEqual(["Smoke.md"]);

    await desktop.evaluate(
      async ({ path, text }) => {
        await window.app.vault.create(path, text);
      },
      { path: moved, text: replacement },
    );
    await expect.poll(() => mobileFile(moved).toString(), syncWait).toBe(replacement);
    expect(mobileNotes()).toEqual([moved, "Smoke.md"]);
  });

  await test.step("Reopen Android and catch up on a note and its PNG attachment", async () => {
    execFileSync("adb", ["shell", "am", "force-stop", "md.obsidian"]);
    // A 1x1 PNG, including non-text bytes.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const text = "# Catch up\n\n![[dot.png]]\n";
    await desktop.evaluate(
      async ({ png, text }) => {
        const { vault } = window.app;
        const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
        await vault.createBinary("dot.png", bytes.buffer);
        await vault.create("Catch up.md", text);
      },
      { png, text },
    );
    expect(mobileNotes()).toEqual([moved, "Smoke.md"]);
    await android.app.open();
    await expect.poll(() => mobileFile("Catch up.md").toString(), syncWait).toBe(text);
    await expect.poll(() => mobileFile("dot.png").toString("base64"), syncWait).toBe(png);
    expect(mobileNotes()).toEqual([moved, "Catch up.md", "Smoke.md"]);
    expect(mobileFile(moved).toString()).toBe(replacement);
    expect(readFileSync(join(vault, moved), "utf8")).toBe(replacement);
  });
});
