import { expect, it } from "bun:test";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { createLauncher, waitForCommand } from "./server/process";

it("reports a failed command's exit code before the deadline", async () => {
  const launcher = createLauncher(tmpdir(), "http://127.0.0.1");
  const child = launcher.launch(process.execPath, ["--no-env-file", "-e", "process.exit(7)"]);
  expect(await waitForCommand(child, 3000)).toBe(7);
});

it.skipIf(process.platform === "win32")("reaps a timed-out migration that ignores SIGTERM", async () => {
  const launcher = createLauncher(tmpdir(), "http://127.0.0.1");
  const child = launcher.launch(process.execPath, ["--no-env-file", "-e", `
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    console.log("ready");
  `]);
  try {
    await once(child.stdout!, "data");
    await expect(waitForCommand(child, 50, 100)).rejects.toThrow("timed out");
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    await launcher.stop();
  }
});
