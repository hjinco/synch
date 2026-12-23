import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rename, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const defaultRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const testEmail = "sync-e2e@test.invalid";
export type Runtime = "self-host" | "cloudflare";
export interface TestServer {
  processId: number;
  baseUrl: string;
  logs(): string;
  /** Stop the launcher before copying the local databases and objects. */
  snapshot(destination: string): Promise<void>;
  close(): Promise<void>;
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string") throw new Error("Missing listening address");
  return address.port;
}

export function startServer(
  runtime: Runtime,
  checkoutRoot = defaultRoot,
  template?: string,
  snapshot?: string,
): Promise<TestServer> {
  return launchServer(runtime, checkoutRoot, template, undefined, snapshot);
}

// Restart the same self-hosted vault on the same origin. Only the advertised
// version changes. All processes use the checkout's API.
export function startUpgradeServer(previous: LegacyServer = "versioned") {
  return launchServer("self-host", defaultRoot, undefined, previous);
}

type LegacyServer = "versioned" | "unversioned";

// Comparison benchmarks overlay this harness on historical Node checkouts.
export function selfHostTarget(checkoutRoot: string) {
  const api = path.join(checkoutRoot, "apps/api");
  const bunSeed = path.join(api, "test/self-host/seed-entry.ts");
  if (existsSync(bunSeed)) return { runtime: "bun", command: "bun", entry: bunSeed } as const;
  const bun = path.join(api, "src/deploy/targets/bun-community/main.ts");
  if (existsSync(bun)) return { runtime: "bun", command: "bun", entry: bun } as const;
  const node = path.join(api, "src/deploy/targets/node-community/main.ts");
  return {
    runtime: "node",
    command: path.join(api, "node_modules/.bin/tsx"),
    entry: existsSync(node) ? node : path.join(api, "src/self-host.ts"),
  } as const;
}

async function launchServer(
  runtime: Runtime,
  checkoutRoot: string,
  template: string | undefined,
  previousVersion?: LegacyServer,
  snapshot?: string,
) {
  let legacy = previousVersion !== undefined;
  const apiRoot = path.join(checkoutRoot, "apps/api");
  const port = await freePort();
  const directory = await mkdtemp(path.join(tmpdir(), `synch-sync-e2e-${runtime}-`));
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = "";
  let child: ChildProcess | undefined;
  // Do not inherit production credentials or local .env/.dev.vars files.
  const env = {
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: directory,
    TMPDIR: process.env.TMPDIR,
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
  };
  function launch(command: string, args: string[], extra: Record<string, string> = {}) {
    const launched = spawn(command, args, {
      cwd: directory,
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    launched.stdout?.on("data", (chunk) => {
      output = (output + chunk).slice(-64 * 1024);
    });
    launched.stderr?.on("data", (chunk) => {
      output = (output + chunk).slice(-64 * 1024);
    });
    return launched;
  }
  async function stop() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      signalTree(child, "SIGTERM");
      const timer = setTimeout(() => child && signalTree(child, "SIGKILL"), 5_000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  async function close() {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
  const state = runtime === "cloudflare" ? path.join(directory, "state") : directory;
  const staging = path.join(directory, "template");
  let publishTemplate: (() => Promise<void>) | undefined;
  let restart: ((legacy: boolean) => Promise<void>) | undefined;
  try {
    if (snapshot) await cp(snapshot, state, { recursive: true });
    const vars = {
      BETTER_AUTH_SECRET: "e2e-auth-secret-only-for-isolated-local-tests",
      SYNC_TOKEN_SECRET: "e2e-sync-secret-only-for-isolated-local-tests",
      AUTH_ALLOWED_EMAILS: testEmail,
    };
    if (runtime === "self-host") {
      const { runtime: engine, command, entry } = selfHostTarget(checkoutRoot);
      const selfHost = (preload?: string) =>
        launch(
          command,
          [
            ...(engine === "bun" ? ["--no-env-file"] : []),
            ...(preload ? ["--require", preload] : []),
            entry,
          ],
          {
            ...vars,
            PUBLIC_URL: baseUrl,
            PORT: String(port),
            HOST: "127.0.0.1",
            DATA_DIR: directory,
          },
        );
      if (legacy) {
        // Override the process-local JSON module before loading the API.
        // No changes to the checkout or production version selection.
        const preload = path.join(directory, "previous.mjs");
        const metadata = JSON.stringify(path.join(apiRoot, "metadata.json"));
        const change =
          previousVersion === "unversioned"
            ? "delete metadata.version"
            : "metadata.version = '2026.12.14'";
        await writeFile(preload, `import metadata from ${metadata};\n${change};\n`);
        child = selfHost(preload);
        restart = async (previous) => {
          await stop();
          child = selfHost(previous ? preload : undefined);
          await ready(child);
        };
      } else child = selfHost();
    } else {
      const parsed = ts.parseConfigFileTextToJson(
        "wrangler.jsonc",
        await readFile(path.join(apiRoot, "wrangler.jsonc"), "utf8"),
      );
      if (parsed.error)
        throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));
      // This config comes from the checked-out API project, not from a remote artifact.
      const config = parsed.config as {
        env?: unknown;
        secrets?: unknown;
        build?: { command?: string; cwd?: string };
        main: string;
        assets: { directory: string };
        vars?: Record<string, unknown>;
        d1_databases: { database_id: string; migrations_dir: string; [key: string]: unknown }[];
      };
      // Production community Worker/DO/D1/R2. Managed policy has separate API integration coverage.
      delete config.env;
      delete config.secrets;
      // The copied config runs in temporary storage; resolve custom builds from the API checkout.
      if (config.build?.command) {
        config.build.cwd = path.resolve(apiRoot, config.build.cwd ?? ".");
      }
      config.main = path.join(apiRoot, config.main);
      config.assets.directory = path.join(apiRoot, config.assets.directory);
      // The sequential benchmark driver owns a separate template per checkout and invocation.
      const reuse = template !== undefined && existsSync(template);
      const cacheAssets =
        config.build?.command === "pnpm run build:public" && config.build.cwd === apiRoot;
      if (reuse && cacheAssets) {
        delete config.build;
        config.assets.directory = path.join(template, "assets");
      }
      config.vars = { ...config.vars, ...vars, BETTER_AUTH_URL: baseUrl };
      config.d1_databases = config.d1_databases.map((db) => ({
        ...db,
        database_id: "00000000-0000-0000-0000-000000000001",
        migrations_dir: path.join(apiRoot, db.migrations_dir),
      }));
      const configPath = path.join(directory, "wrangler.json");
      await writeFile(configPath, JSON.stringify(config));
      const wrangler = path.join(apiRoot, "node_modules/.bin/wrangler");
      if (snapshot) {
        if (!reuse) throw new Error("Cloudflare snapshot requires its migration template");
      } else if (reuse) {
        await cp(path.join(template, "state"), state, { recursive: true });
      } else {
        child = launch(wrangler, [
          "d1",
          "migrations",
          "apply",
          "DB",
          "--local",
          "--config",
          configPath,
          "--persist-to",
          state,
        ]);
        const migrationTimer = setTimeout(() => child && signalTree(child, "SIGTERM"), 30_000);
        let code: unknown;
        try {
          const result: unknown[] = await once(child, "exit");
          code = result[0];
        } finally {
          clearTimeout(migrationTimer);
        }
        if (code !== 0) throw new Error(`D1 migration failed: ${output}`);
        if (template) {
          // Copy only the state produced by the exited migration process, before dev starts.
          await cp(state, path.join(staging, "state"), { recursive: true });
          publishTemplate = async () => {
            if (cacheAssets)
              await cp(config.assets.directory, path.join(staging, "assets"), { recursive: true });
            await rename(staging, template);
          };
        }
      }
      child = launch(wrangler, [
        "dev",
        "--local",
        "--config",
        configPath,
        "--persist-to",
        state,
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--inspector-port",
        "0",
      ]);
    }
    await ready(child);
    await publishTemplate?.();
    return {
      get processId() {
        return child!.pid!;
      },
      baseUrl,
      logs: () => output,
      close,
      async snapshot(destination: string) {
        await stop();
        await cp(state, destination, { recursive: true });
      },
      async upgrade() {
        if (!restart || !legacy) throw new Error("Server has no pending upgrade");
        await restart(false);
        legacy = false;
      },
      async downgrade() {
        if (!restart || legacy) throw new Error("Server has not upgraded");
        await restart(true);
        legacy = true;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }

  async function ready(child: ChildProcess) {
    const deadline = Date.now() + 60_000;
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Server exited: ${output}`);
      const healthy = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) }).then(
        (response) => response.ok,
        () => false,
      );
      if (healthy) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Server readiness timed out: ${output}`);
  }
}
