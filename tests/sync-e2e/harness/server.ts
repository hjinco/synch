import type { Runtime } from "@synch/sync-testkit/server";

export function testRuntimes(): Runtime[] {
  const selected = process.env.SYNC_E2E_RUNTIME;
  if (!selected) return ["self-host", "cloudflare"];
  if (selected === "bun" || selected === "node") return ["self-host"];
  if (selected === "self-host" || selected === "cloudflare") return [selected];
  throw new Error(`Invalid SYNC_E2E_RUNTIME: ${selected}`);
}
