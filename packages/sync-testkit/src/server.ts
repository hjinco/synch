import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startCloudflare } from "./server/cloudflare";
import { createLauncher, freePort } from "./server/process";
import { startSelfHost, type LegacyServer } from "./server/self-host";

export { freePort };
export { selfHostTarget } from "./server/self-host";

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

interface ServerOptions {
  checkoutRoot?: string;
  template?: string;
  snapshot?: string;
}

export function startServer(runtime: Runtime, options: ServerOptions = {}): Promise<TestServer> {
  return launchServer({ ...options, runtime });
}

// Restart the same self-hosted vault on the same origin. Only the advertised
// version changes. All processes use the checkout's API.
export function startUpgradeServer(previous: LegacyServer = "versioned") {
  return launchServer({ runtime: "self-host", previousVersion: previous });
}

interface LaunchOptions extends ServerOptions {
  runtime: Runtime;
  previousVersion?: LegacyServer;
}

async function launchServer({ runtime, checkoutRoot = defaultRoot, template, snapshot, previousVersion }: LaunchOptions) {
  let legacy = previousVersion !== undefined;
  const port = await freePort();
  const directory = await mkdtemp(path.join(tmpdir(), `synch-sync-e2e-${runtime}-`));
  const baseUrl = `http://127.0.0.1:${port}`;
  const launcher = createLauncher(directory, baseUrl);
  async function close() {
    await launcher.stop();
    await rm(directory, { recursive: true, force: true });
  }
  const state = runtime === "cloudflare" ? path.join(directory, "state") : directory;
  let restart: ((legacy: boolean) => Promise<void>) | undefined;
  try {
    if (snapshot) await cp(snapshot, state, { recursive: true });
    const vars = {
      BETTER_AUTH_SECRET: "e2e-auth-secret-only-for-isolated-local-tests",
      SYNC_TOKEN_SECRET: "e2e-sync-secret-only-for-isolated-local-tests", AUTH_ALLOWED_EMAILS: testEmail,
    };
    const context = { checkoutRoot, directory, baseUrl, port, vars, launcher };
    if (runtime === "self-host") {
      restart = await startSelfHost(context, previousVersion);
    } else {
      await startCloudflare({ ...context, state, template, snapshot });
    }
    return {
      get processId() { return launcher.processId; },
      baseUrl, logs: launcher.logs, close,
      async snapshot(destination: string) {
        await launcher.stop();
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
  } catch (error) { await close(); throw error; }
}
