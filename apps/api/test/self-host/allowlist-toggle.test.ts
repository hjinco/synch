import { mkdtempSync, rmSync } from "node:fs";
import metadata from "../../metadata.json";
import { reserveFreePort } from "./port";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBunRuntime,
  type BunRuntime,
} from "../../src/deploy/targets/bun-community/application";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/bun/local-disk-object-storage";

import { spawnServer, killAndWaitForExit } from "./harness";

describe("self-hosted Bun runtime: password sign-up / allowlist gating", () => {
  let cleanup: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanup.reverse()) {
      await fn();
    }
    cleanup = [];
  });

  it("constructs the Bun runtime with no AUTH_ALLOWED_EMAILS once password sign-up is disabled, and actually disables password sign-up", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-allowlist-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));

    let runtime: BunRuntime | undefined;
    await expect(
      (async () => {
        runtime = await createBunRuntime({
          dataDir,
          publicUrl: "http://127.0.0.1:8787",
          betterAuthSecret: "test-secret-test-secret-test-secret",
          authAllowedEmails: undefined,
          emailAndPassword: "disabled",
          syncTokenSecret: "test-sync-token-secret-test-sync",
          blobStorage: new LocalDiskBlobObjectStorage(path.join(dataDir, "blobs")),
        });
      })(),
    ).resolves.not.toThrow();
    cleanup.push(() => runtime?.dispose());

    const health = await runtime?.fetch(new Request("http://127.0.0.1:8787/health"));
    expect(health?.status).toBe(200);
    expect(await health?.json()).toMatchObject({
      ok: true,
      service: "synch-api",
      version: metadata.version,
    });

    // Proves emailAndPassword actually reached createBetterAuth rather than
    // merely being accepted as a config field: with the provider disabled,
    // sign-up must be rejected even though no allowlist gates it.
    const signUp = await runtime?.fetch(
      new Request("http://127.0.0.1:8787/v1/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:8787" },
        body: JSON.stringify({
          email: "nobody@example.com",
          password: "correct horse battery staple",
          name: "Nobody",
        }),
      }),
    );
    expect(signUp?.status).toBeGreaterThanOrEqual(400);
  });

  it("fails to boot the self-host CLI without AUTH_ALLOWED_EMAILS when password sign-up is enabled (the default)", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-allowlist-"));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const port = await reserveFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const child = spawnServer({
      DATA_DIR: dataDir,
      PORT: String(port),
      PUBLIC_URL: baseUrl,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
      SYNC_TOKEN_SECRET: "test-sync-token-secret-test-sync",
    });
    cleanup.push(() => killAndWaitForExit(child));

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("self-host process did not exit within 10s")),
          10_000,
        );
        child.once("exit", (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal });
        });
      },
    );

    expect(exit.code).not.toBe(0);
  });
});
