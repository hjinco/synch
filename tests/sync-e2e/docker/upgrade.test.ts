import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { freePort, testEmail } from "@synch/sync-testkit/server";
import { expect, it, vi } from "vitest";
import { createVault, signUp } from "@synch/sync-testkit/account";
import { Device } from "../harness/device";

const exec = promisify(execFile);
async function docker(...args: string[]) {
  const { stdout } = await exec("docker", args);
  return stdout.trim();
}

it("reads and edits an existing encrypted note after upgrading the API image", async ({ onTestFinished }) => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const volume = await docker("volume", "create");

  async function withServer<T>(image: string, run: () => Promise<T>) {
    const id = await docker("create", "--pull=never",
      "--publish", `127.0.0.1:${port}:8787`, "--volume", `${volume}:/data`,
      "--env", `PUBLIC_URL=${baseUrl}`, "--env", `AUTH_ALLOWED_EMAILS=${testEmail}`,
      "--env", "BETTER_AUTH_SECRET=upgrade-test-auth-secret-only-for-local-use",
      "--env", "SYNC_TOKEN_SECRET=upgrade-test-sync-secret-only-for-local-use",
      image);
    try {
      await docker("start", id);
      await vi.waitFor(async () => {
        const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
        expect(health.ok).toBe(true);
      }, { timeout: 30_000, interval: 250 });
      const result = await run();
      await docker("stop", id);
      return result;
    } catch (error) {
      const { stdout, stderr } = await exec("docker", ["logs", "--tail", "100", id]);
      console.error(image, stdout, stderr);
      throw error;
    } finally {
      await docker("rm", "--force", id);
    }
  }

  const path = "Notes/upgrade.md";
  const original = "A note written before the upgrade.\n";
  const edited = original + "An edit from the new device.\n";
  try {
    const { remote, first } = await withServer(
      process.env.SYNC_UPGRADE_FROM_IMAGE ?? "ghcr.io/hjinco/synch-api:latest", async () => {
        const cookie = await signUp(baseUrl);
        const remote = await createVault(baseUrl, cookie);
        const first = new Device("original device", baseUrl, remote, remote.key);
        onTestFinished(() => first.close());
        await first.initialize(remote);
        await first.connect();
        await first.write(path, original);
        await first.sync();
        expect(await first.runtime.hasPendingMutations()).toBe(false);
        await first.disconnect();
        return { remote, first };
      });

    await withServer(process.env.SYNC_UPGRADE_TO_IMAGE ?? "synch-api:ci", async () => {
      const second = new Device("new device", baseUrl, remote, await remote.unlock());
      onTestFinished(() => second.close());
      await second.initialize(remote);
      await second.connect();
      await second.sync();
      expect(await second.vault.readText(path)).toBe(original);

      await second.write(path, edited);
      await second.sync();
      expect(await second.runtime.hasPendingMutations()).toBe(false);
      await second.disconnect();
      await first.connect();
      await first.sync();
      expect(await first.vault.readText(path)).toBe(edited);
      await first.disconnect();
    });
  } finally {
    await docker("volume", "rm", volume);
  }
});
