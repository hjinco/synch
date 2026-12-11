export { startServer, testEmail, type Runtime, type TestServer } from "@synch/sync-testkit/server";

import type { Runtime } from "@synch/sync-testkit/server";

export function testRuntimes(): Runtime[] {
  const selected = process.env.SYNC_E2E_RUNTIME;
  if (!selected) return ["node", "cloudflare"];
  if (selected === "node" || selected === "cloudflare") return [selected];
  throw new Error(`Invalid SYNC_E2E_RUNTIME: ${selected}`);
}
