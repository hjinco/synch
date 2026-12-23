import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { createVault, signUp } from "@synch/sync-testkit/account";
import { startServer, testEmail, type TestServer } from "@synch/sync-testkit/server";
import { Device } from "../../harness/device";
import { testRuntimes } from "../../harness/server";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const exec = promisify(execFile);
let bin: string;

beforeAll(async () => {
  if (process.env.SYNC_E2E_CLI_BIN) {
    bin = process.env.SYNC_E2E_CLI_BIN;
    return;
  }
  await exec("cargo", ["build", "--locked", "-p", "synch-cli"], { cwd: root });
  const { stdout } = await exec("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: root,
  });
  const target = (JSON.parse(stdout) as { target_directory: string }).target_directory;
  bin = path.join(target, "debug", process.platform === "win32" ? "synch.exe" : "synch");
}, 300_000);

describe.each(testRuntimes())("Rust CLI with a Wasm peer (%s)", (runtime) => {
  let server: TestServer;
  let directory: string;
  let vault: string;
  beforeAll(async () => {
    server = await startServer(runtime);
    directory = await mkdtemp(path.join(tmpdir(), "synch-native-cli-"));
    vault = path.join(directory, "vault");
    await mkdir(vault);
  });
  afterAll(async () => {
    await server?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function command(args: string[]) {
    const child = spawn(bin, ["--vault", vault, ...args], {
      env: { ...process.env, SYNCH_DATA_DIR: path.join(directory, "data") },
      stdio: "pipe",
    });
    let output = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const done = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      output: string;
      stderr: string;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, output, stderr }));
    });
    async function waitForLine(pattern: RegExp) {
      return vi.waitFor(
        () => {
          const match = output.match(pattern);
          if (!match) throw new Error(`Waiting for ${pattern} (exit ${child.exitCode}): ${stderr}`);
          return match[1] ?? match[0];
        },
        { timeout: 15_000, interval: 50 },
      );
    }
    return { child, done, waitForLine };
  }

  it("authenticates, reconciles concurrent edits and watches a vault across restarts", async () => {
    const cookie = await signUp(server.baseUrl);
    const remote = await createVault(server.baseUrl, cookie);
    const login = command(["login", "--api-url", server.baseUrl]);
    try {
      const code = await login.waitForLine(/^Code: (.+)$/m);
      const headers = { cookie, origin: server.baseUrl, referer: server.baseUrl + "/device" };
      const claim = await fetch(
        server.baseUrl + "/v1/auth/device?user_code=" + encodeURIComponent(code),
        { headers },
      );
      expect(claim.status).toBe(200);
      const approval = await fetch(`${server.baseUrl}/v1/auth/device/approve`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ userCode: code }),
      });
      expect(approval.status, await approval.text()).toBe(200);
      const result = await login.done;
      expect(result.code, result.stderr).toBe(0);
    } finally {
      login.child.kill();
    }
    const credentials = path.join(directory, "data", "credentials.json");
    if (process.platform !== "win32") expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    const wrong = command(["vault", "connect", "--vault-id", remote.id]);
    wrong.child.stdin.end("wrong password\n");
    expect((await wrong.done).code).toBe(1);
    const connect = command(["vault", "connect", "--vault-id", remote.id]);
    connect.child.stdin.end("sync e2e vault password\n");
    const result = await connect.done;
    expect(result.code, result.stderr).toBe(0);
    const status = await command(["status"]).done;
    expect(status.code, status.stderr).toBe(0);
    expect(status.output).toContain(testEmail);
    expect(status.output).toContain(remote.id);
    expect(status.output).toContain("Pending local changes: no");
    const localId = status.output.match(/^Local vault ID: (.+)$/m)?.[1];
    expect(localId).toBeTruthy();
    const replicaDir = path.join(directory, "data", "vaults", localId!);
    expect((await stat(path.join(replicaDir, "sync.sqlite"))).isFile()).toBe(true);
    expect((await stat(path.join(replicaDir, "writer.lock"))).isFile()).toBe(true);
    for (const name of ["sync.sqlite", "cli.lock", "writer.lock"]) {
      await expect(stat(path.join(vault, ".synch", name))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    async function successful(args: string[]) {
      const result = await command(args).done;
      expect(result.code, result.stderr).toBe(0);
    }
    const peer = new Device("Wasm", server.baseUrl, remote, await remote.unlock());
    try {
      await peer.initialize(remote);
      await peer.connect();
      await peer.write("from-plugin.md", "from Wasm");
      await peer.sync();
      await writeFile(path.join(vault, "local.md"), "from Rust");
      await successful(["pull"]);
      expect(await readFile(path.join(vault, "from-plugin.md"), "utf8")).toBe("from Wasm");
      await peer.sync();
      expect(await peer.vault.exists("local.md")).toBe(false);
      await successful(["sync"]);
      await peer.sync();
      expect(await peer.vault.readText("local.md")).toBe("from Rust");

      // Replacing a large original still needs a streaming comparison even
      // when the incoming revision fits in a single block.
      const large = "x".repeat(9 * 1024 ** 2);
      await peer.write("shrinking.md", large);
      await peer.sync();
      await successful(["sync"]);
      expect((await stat(path.join(vault, "shrinking.md"))).size).toBe(large.length);
      await peer.write("shrinking.md", "one line\n");
      await peer.sync();
      await successful(["sync"]);
      expect(await readFile(path.join(vault, "shrinking.md"), "utf8")).toBe("one line\n");

      await peer.write("conflict.png", new Uint8Array([1]));
      await peer.sync();
      await successful(["sync"]);
      // A normal update of an existing binary must use the native capture
      // path and leave no operation behind after the SQLite commit.
      await peer.write("conflict.png", new Uint8Array([0, 255, 1]));
      await peer.sync();
      await successful(["sync"]);
      expect([...(await readFile(path.join(vault, "conflict.png")))]).toEqual([0, 255, 1]);
      expect(await readdir(path.join(vault, ".synch", "replacements-v1", "cli"))).toEqual([]);

      // Both sides edited the same binary offline. Preserve both versions on disk.
      await writeFile(path.join(vault, "conflict.png"), new Uint8Array([2]));
      await peer.write("conflict.png", new Uint8Array([3]));
      await peer.sync();
      await successful(["sync"]);
      const copies = (await readdir(vault)).filter(
        (name) => name.startsWith("conflict") && name.endsWith(".png"),
      );
      expect(copies).toHaveLength(2);
      const versions = await Promise.all(copies.map((name) => readFile(path.join(vault, name))));
      expect(versions.map((bytes) => [...bytes])).toEqual(expect.arrayContaining([[2], [3]]));

      if (process.platform !== "win32") {
        const outside = path.join(directory, "outside");
        await mkdir(outside);
        await symlink(outside, path.join(vault, "linked"));
        await peer.write("linked/remote.md", "deferred");
        await peer.sync();
        await successful(["sync"]);
        expect(await readdir(outside)).toEqual([]);
        await rm(path.join(vault, "linked"));
        await successful(["sync"]);
        expect(await readFile(path.join(vault, "linked", "remote.md"), "utf8")).toBe("deferred");
      }

      const watch = command(["watch"]);
      try {
        await watch.waitForLine(/Watching for changes/);
        const locked = await command(["sync"]).done;
        expect(locked.code, locked.stderr).toBe(1);
        await successful(["status"]);
        await writeFile(path.join(vault, "watched.md"), "edited during watch");
        await vi.waitFor(
          async () => {
            expect(await peer.vault.readText("watched.md")).toBe("edited during watch");
          },
          { timeout: 10_000, interval: 250 },
        );
        await peer.write("remote-watch.md", "remote notification");
        await peer.sync();
        await vi.waitFor(
          async () =>
            expect(await readFile(path.join(vault, "remote-watch.md"), "utf8")).toBe(
              "remote notification",
            ),
          { timeout: 10_000 },
        );
      } finally {
        watch.child.kill("SIGTERM");
        await watch.done;
      }
      const stopped = await watch.done;
      // Node terminates Windows children directly. Reopening the store below
      // also checks that an unhandled process exit releases the writer lock.
      if (process.platform === "win32") expect(stopped.signal).toBe("SIGTERM");
      else expect(stopped.code, stopped.stderr).toBe(0);
      await successful(["sync"]);

      // Stop only this test's watcher without letting it run a shutdown hook.
      // The edit may already be queued or still unobserved when it dies.
      const interrupted = command(["watch"]);
      try {
        await interrupted.waitForLine(/Watching for changes/);
        await writeFile(path.join(vault, "interrupted.md"), "saved before termination");
      } finally {
        interrupted.child.kill("SIGKILL");
        await interrupted.done;
      }
      expect((await interrupted.done).signal).toBe("SIGKILL");
      await successful(["sync"]);
      expect(await readFile(path.join(vault, "interrupted.md"), "utf8")).toBe(
        "saved before termination",
      );
      await vi.waitFor(
        async () => {
          expect(await peer.vault.readText("interrupted.md")).toBe("saved before termination");
        },
        { timeout: 10_000 },
      );
    } finally {
      await peer.close();
    }
    const logout = await command(["logout"]).done;
    expect(logout.code, logout.stderr).toBe(0);
    expect((await command(["status"]).done).output).toContain("Account: not signed in");
  }, 90_000);
});
