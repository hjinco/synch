import { afterAll, beforeAll } from "bun:test";
import { signUpSession } from "@synch/sync-testkit/account";
import {
  startServer,
  startUpgradeServer,
  type Runtime,
  type TestServer,
} from "@synch/sync-testkit/server";

// Share the server and login only within the registering suite. Tests that
// restart the server or change versions manage their own isolated deployment.
export function suiteAccount(runtime: Runtime | "legacy" = "self-host") {
  let server: TestServer;
  let session: Awaited<ReturnType<typeof signUpSession>>;
  beforeAll(async () => {
    server = runtime === "legacy" ? await startUpgradeServer() : await startServer(runtime);
    session = await signUpSession(server.baseUrl);
  });
  afterAll(async () => server?.close());
  return () => ({ ...session, baseUrl: server.baseUrl, logs: () => server.logs() });
}

export function testRuntimes(): Runtime[] {
  const selected = process.env.SYNC_E2E_RUNTIME;
  if (!selected) return ["self-host", "cloudflare"];
  if (selected === "bun" || selected === "node") return ["self-host"];
  if (selected === "self-host" || selected === "cloudflare") return [selected];
  throw new Error(`Invalid SYNC_E2E_RUNTIME: ${selected}`);
}
