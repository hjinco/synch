import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, vi, type TestContext } from "bun:test";
import { z } from "zod";
import type { Transfer } from "../../contracts/typescript/schema";

const bin = fileURLToPath(
  new URL(
    `../../../target/adaptive-e2e/release/synch${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);
const MiB = 1024 ** 2;

const localSnapshot = z.strictObject({
  cursor: z.int().nonnegative(),
  pending: z.boolean(),
  recovering: z.boolean(),
  entries: z.array(
    z.strictObject({
      path: z.string().min(1),
      id: z.string().min(1),
      hash: z.string().nullable(),
    }),
  ),
});

export async function cli(
  baseUrl: string,
  sessionToken: string,
  remoteVaultId: string,
  upgrade = false,
  { shared = false, context }: { shared?: boolean; context?: TestContext } = {},
) {
  // Concurrent tests must register cleanup on their own test context.
  const cleanup = (fn: () => Promise<void>) =>
    context ? context.onTestFinished(fn) : onTestFinished(fn);
  const running = new Map<ChildProcess, Promise<number | null>>();
  const root = await mkdtemp(join(tmpdir(), "synch-adaptive-"));
  cleanup(async () => {
    // A failed simultaneous sync can leave sibling commands in flight.
    for (const child of running.keys()) child.kill("SIGKILL");
    await Promise.allSettled(running.values());
    await rm(root, { recursive: true, force: true });
  });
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
    loseCommit?: boolean;
    hold?: Transfer | "commit";
    offlineScan?: boolean;
    cancel?: boolean;
    diskFull?: "open" | "append" | "install";
    expectedError?: string;
  };
  function launch(
    args: string[],
    { offlineScan, cancel, diskFull, loseCommit, hold }: Faults = {},
  ) {
    context?.signal.throwIfAborted();
    const child = spawn(bin, ["--vault", vault, ...args], {
      env: {
        ...process.env,
        SYNCH_DATA_DIR: data,
        SYNCH_API_URL: baseUrl,
        SYNCH_TEST_SHARED: shared ? "1" : undefined,
        SYNCH_TEST_HOLD: hold,
        SYNCH_TEST_LOSE_COMMIT: loseCommit ? "1" : undefined,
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
    const ready = Promise.withResolvers<number>();
    child.stderr.on("data", (chunk: Buffer) => {
      error += chunk.toString();
      const marker =
        hold && error.match(/^Waiting before (upload|download|commit) at cursor (\d+)\r?\n/m);
      if (marker && marker[1] === hold) ready.resolve(Number(marker[2]));
    });
    const done = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    running.set(child, done);
    const finished = () => {
      running.delete(child);
    };
    void done.then(finished, finished);
    if (!hold) child.stdin.end(args[0] === "vault" ? "sync e2e vault password\n" : "");
    return {
      child,
      done,
      ready: ready.promise,
      get output() {
        return output;
      },
      get error() {
        return error;
      },
    };
  }
  async function watch() {
    const watcher = launch(["watch"]);
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      watcher.child.kill("SIGTERM");
      const status = await watcher.done;
      if (process.platform !== "win32") expect(status, watcher.error).toBe(0);
    };
    cleanup(stop);
    await vi.waitFor(
      () => expect(watcher.output, watcher.error).toContain("Watching for changes"),
      { timeout: 15000 },
    );
    return stop;
  }
  async function command(args: string[], faults: Faults = {}) {
    const { cancel, expectedError, diskFull, loseCommit } = faults;
    const run = launch(args, faults);
    const status = await run.done;
    const { output, error } = run;
    if (loseCommit) {
      expect(status, error).toBe(86);
      expect(error).toContain("Interrupted after accepted commit");
      return output;
    }
    const failure = cancel ? "Cancelled adaptive transfer" : expectedError;

    stderr = error;
    expect(status, error + output).toBe(failure ? 1 : 0);
    if (failure) expect(error).toContain(failure);
    expect(error.includes("Download deferred: insufficient local disk space.")).toBe(!!diskFull);
    return output;
  }
  function report(output: string) {
    const stats = JSON.parse(output.match(/^Adaptive test (.+)$/m)?.[1] ?? "null");
    expect(stats, output).toMatchObject({ closed: true });
    expect(stats.metrics.peakChargedBytes).toBeLessThanOrEqual(44 * MiB);
    expect(stats.metrics.peakLegacyOverageBytes).toBe(0);
    expect(stats.metrics.peakExclusiveOverageBytes).toBe(0);
    return stats;
  }
  await command(["vault", "connect", "--vault-id", remoteVaultId]);
  const file = join(vault, "large.png");
  return {
    vault,
    watch,
    command,
    report,
    async inspect() {
      // An invalid URL makes even constructing the API client a test failure.
      const output = await command(["status", "--local-snapshot", "--api-url", "offline"]);
      return localSnapshot.parse(JSON.parse(output));
    },
    async during(
      hold: Transfer | "commit",
      paused: (cursor: number) => Promise<void>,
      restart = false,
    ) {
      const run = launch(["sync"], { hold });
      try {
        const cursor = await Promise.race([
          run.ready,
          run.done.then(() => {
            throw new Error(`Exited before ${hold}: ${run.error}`);
          }),
        ]);
        await paused(cursor);
        run.child.stdin.end(restart ? "restart\n" : "resume\n");
        const status = await run.done;
        if (restart) {
          expect(status, run.error).toBe(87);
          return;
        }
        // A one-shot CLI can detect that the editor removed the source
        // before the final read. Its next invocation will scan the vault.
        const stale = hold === "upload" && status === 1;
        if (stale)
          expect(run.error.split(/\r?\n/)).toContain("error: Vault changed during a local read");
        else expect(status, run.error).toBe(0);
        const state = report(run.output);
        if (stale) expect(state).toMatchObject({ pending: true, cursor });
        return state;
      } finally {
        if (run.child.exitCode === null) run.child.kill();
        await run.done;
      }
    },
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
    listRootFiles: async () =>
      (await readdir(vault, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort(),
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
      if (!upgrade && !shared) expect(stats.metrics.stageTimings.http.calls).toBeGreaterThan(0);
      if (cancel) expect(stats.overlap).toBe(true);
      return stats;
    },
  };
}
