import { Database } from "bun:sqlite";
import { expect, onTestFinished, vi } from "bun:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { freePort, testEmail } from "@synch/sync-testkit/server";
import images from "./images.json";

const exec = promisify(execFile);
async function docker(...args: string[]) {
  const { stdout } = await exec("docker", args);
  return stdout.trim();
}

// Keep the object store off the host network. Each test owns the bucket
// and the network for the lifetime of both API images.
async function startS3() {
  const accessKey = "upgrade",
    secretKey = "upgrade-test-s3-secret";
  const bucket = "objects",
    region = "us-east-1";
  const network = await docker("network", "create", "synch-upgrade-" + randomUUID());
  let container: string | undefined;
  onTestFinished(async () => {
    if (container) await docker("rm", "--force", "--volumes", container);
    await docker("network", "rm", network);
  });
  const id = await docker(
    "run",
    "--pull=never",
    "--detach",
    "--network",
    network,
    "--network-alias",
    "storage",
    "--env",
    `AWS_ACCESS_KEY_ID=${accessKey}`,
    "--env",
    `AWS_SECRET_ACCESS_KEY=${secretKey}`,
    "--env",
    `S3_BUCKET=${bucket}`,
    images.seaweedfs,
    "mini",
    "-dir=/data",
  );
  container = id;
  await vi.waitFor(
    () =>
      docker(
        "exec",
        id,
        "curl",
        "--fail",
        "--silent",
        "--show-error",
        "--head",
        "--max-time",
        "2",
        "--aws-sigv4",
        `aws:amz:${region}:s3`,
        "--user",
        `${accessKey}:${secretKey}`,
        `http://127.0.0.1:8333/${bucket}`,
      ),
    { interval: 500, timeout: 30_000 },
  );
  return [
    "--network",
    network,
    "--env",
    "BLOB_STORAGE=s3",
    "--env",
    "S3_ENDPOINT=http://storage:8333",
    "--env",
    `S3_BUCKET=${bucket}`,
    "--env",
    `S3_REGION=${region}`,
    "--env",
    `S3_ACCESS_KEY_ID=${accessKey}`,
    "--env",
    `S3_SECRET_ACCESS_KEY=${secretKey}`,
  ];
}

async function checkVolume(
  container: string,
  vaultId: string,
  storage: "disk" | "s3",
  crashed: boolean,
) {
  // Include WAL sidecars after a hard stop. Recovery and checks only touch
  // the copy, so the next boot must recover the original volume itself.
  const copy = await mkdtemp(join(tmpdir(), "synch-upgrade-"));
  try {
    await docker("cp", container + ":/data/.", copy);
    // A silent fallback to local storage would otherwise pass the S3 round trip.
    expect(existsSync(join(copy, "blobs", vaultId))).toBe(storage === "disk");
    const vault = `vaults/${vaultId}.sqlite`;
    // A WAL with only its 32-byte header would not exercise frame recovery.
    if (crashed) expect((await stat(join(copy, vault + "-wal"))).size).toBeGreaterThan(32);
    for (const file of ["app.db", vault]) {
      const db = new Database(join(copy, file), { readwrite: true });
      try {
        expect(db.query("PRAGMA integrity_check").values(), file).toEqual([["ok"]]);
        expect(db.query("PRAGMA foreign_key_check").values(), file).toEqual([]);
      } finally {
        db.close(true);
      }
    }
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

export async function deployment(storage: "disk" | "s3") {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const volume = await docker("volume", "create");
  onTestFinished(async () => {
    await docker("volume", "rm", volume);
  });
  const storageArgs = storage === "s3" ? await startS3() : [];

  async function withServer<T extends { id: string }>(
    image: string,
    run: () => Promise<T>,
    stop: "stop" | "kill" = "stop",
  ) {
    const id = await docker(
      "create",
      "--pull=never",
      "--publish",
      `127.0.0.1:${port}:8787`,
      "--volume",
      `${volume}:/data`,
      ...storageArgs,
      "--env",
      `PUBLIC_URL=${baseUrl}`,
      "--env",
      `AUTH_ALLOWED_EMAILS=${testEmail}`,
      "--env",
      "BETTER_AUTH_SECRET=upgrade-test-auth-secret-only-for-local-use",
      "--env",
      "SYNC_TOKEN_SECRET=upgrade-test-sync-secret-only-for-local-use",
      image,
    );
    try {
      await docker("start", id);
      await vi.waitFor(
        async () => {
          const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
          expect(health.ok).toBe(true);
          expect(await health.json()).toMatchObject({ ok: true, service: "synch-api" });
        },
        { timeout: 30_000, interval: 250 },
      );
      const vault = await run();
      await docker(stop, id);
      expect(await docker("inspect", "--format", "{{.State.ExitCode}}", id)).toBe(
        stop === "stop" ? "0" : "137",
      );
      await checkVolume(id, vault.id, storage, stop === "kill");
      return vault;
    } catch (error) {
      const { stdout, stderr } = await exec("docker", ["logs", "--tail", "100", id]);
      console.error(image, stdout, stderr);
      throw error;
    } finally {
      await docker("rm", "--force", id);
    }
  }

  return { baseUrl, withServer };
}
