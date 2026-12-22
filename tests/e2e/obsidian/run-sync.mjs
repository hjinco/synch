import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createVault, signUp } from "@synch/sync-testkit/account";
import { startServer, testEmail } from "@synch/sync-testkit/server";

const work = process.env.SYNCH_ANDROID_TEMP;
if (!work) throw new Error("Run through android.sh");
const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, "account.cjs")],
  format: "cjs",
  external: ["obsidian"],
  outdir: work,
  naming: "account.js",
});
if (!bundle.success) throw new AggregateError(bundle.logs, "Unable to build test login");
const server = await startServer("self-host");
try {
  await createVault(server.baseUrl, await signUp(server.baseUrl));
  const port = "tcp:" + new URL(server.baseUrl).port;
  execFileSync("adb", ["reverse", port, port]);
  const run = Bun.spawn(["pnpm", "exec", "e2e", "run", "--config", "e2e/obsidian/sync.config.ts"], {
    env: { ...process.env, SYNCH_TEST_API: server.baseUrl, SYNCH_TEST_EMAIL: testEmail },
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await run.exited;
} finally {
  await server.close();
}
