import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished } from "bun:test";

const bin = fileURLToPath(
  new URL(
    `../../../target/fixed-e2e/release/synch${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);
const MiB = 1024 ** 2;

export async function cli(
  baseUrl: string,
  sessionToken: string,
  remoteVaultId: string,
  upgrade = false,
) {
  const root = await mkdtemp(join(tmpdir(), "synch-fixed-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "state");
  const vault = join(root, "vault");
  await mkdir(data, { mode: 0o700 });
  await mkdir(vault);
  await writeFile(
    join(data, "credentials.json"),
    JSON.stringify({ apiBaseUrl: baseUrl, sessionToken }),
    { mode: 0o600 },
  );

  let stderr = "";
  type Faults = {
    offlineScan?: boolean;
    cancel?: boolean;
    diskFull?: "open" | "append" | "install";
    expectedError?: string;
  };
  async function command(
    args: string[],
    { offlineScan, cancel, diskFull, expectedError }: Faults = {},
  ) {
    const child = spawn(bin, ["--vault", vault, ...args], {
      env: {
        ...process.env,
        SYNCH_DATA_DIR: data,
        SYNCH_API_URL: baseUrl,
        SYNCH_TEST_OFFLINE_SCAN: offlineScan ? "1" : undefined,
        SYNCH_TEST_GRACE: upgrade ? "1" : undefined,
        SYNCH_TEST_CANCEL: cancel ? "1" : undefined,
        SYNCH_TEST_DISK_FULL: diskFull,
      },
      timeout: 40_000,
    });
    let output = "";
    let error = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      error += chunk.toString();
    });
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(args[0] === "vault" ? "sync e2e vault password\n" : "");
    const failure = cancel ? "Cancelled fixed transfer" : expectedError;
    const status = await done;
    stderr = error;
    expect(status, error + output).toBe(failure ? 1 : 0);
    if (failure) expect(error).toContain(failure);
    expect(error.includes("Download deferred: insufficient local disk space.")).toBe(!!diskFull);
    return output;
  }
  function report(output: string) {
    const stats = JSON.parse(output.match(/^Fixed test (.+)$/m)?.[1] ?? "null");
    expect(stats, output).toMatchObject({ closed: true });
    expect(stats.metrics.peakChargedBytes).toBeLessThanOrEqual(44 * MiB);
    expect(stats.metrics.peakLegacyOverageBytes).toBe(0);
    expect(stats.metrics.peakExclusiveOverageBytes).toBe(0);
    return stats;
  }
  await command(["vault", "connect", "--vault-id", remoteVaultId]);
  const file = join(vault, "large.png");
  return {
    get stderr() {
      return stderr;
    },
    async seed() {
      const hash = createHash("sha256");
      const stream = await open(file, "wx");
      try {
        for (let i = 0; i < 48; i++) {
          const chunk = Buffer.alloc(MiB, i);
          await stream.writeFile(chunk);
          hash.update(chunk);
        }
      } finally {
        await stream.close();
      }
      await writeFile(join(vault, "note.md"), "independent");
      return hash.digest("hex");
    },
    async digest() {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    },
    async linkOutside(folder: string) {
      const outside = join(root, "outside");
      await mkdir(outside);
      await symlink(outside, join(vault, folder), "dir");
    },
    note: () => readFile(join(vault, "note.md"), "utf8"),
    text: (name: string) => readFile(join(vault, name), "utf8"),
    write: (name: string, value: string) => writeFile(join(vault, name), value),
    remove: (name: string) => rm(join(vault, name)),
    async blockedSync(expectedError: string) {
      return report(await command(["sync"], { expectedError }));
    },
    async offlineScan() {
      return report(
        await command(["sync"], { offlineScan: true, expectedError: "Stopped before connecting" }),
      );
    },
    async pull(expectedError?: string) {
      const output = await command(["pull"], { expectedError });
      const stats = report(output);
      expect(stats).toMatchObject({ uploads: 0, commits: 0, pending: false });
      return stats.cursor;
    },
    async sync(cancel = false, diskFull?: Faults["diskFull"]) {
      const output = await command(["sync"], { cancel, diskFull });
      const stats = report(output);
      expect(stats.cancelled).toBe(cancel);
      if (!upgrade) expect(stats.metrics.stageTimings.http.calls).toBeGreaterThan(0);
      if (cancel) expect(stats.overlap).toBe(true);
      return stats;
    },
  };
}
