import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Collect every host's result even if an earlier client fails. Use the CI
// coverage check so a filter matching zero tests cannot silently pass.
const reports = mkdtempSync(join(tmpdir(), "synch-contracts-"));
const failed: string[] = [];
try {
  for (const host of ["rust", "wasm", "cli", "obsidian", "interop"]) {
    const env = { ...process.env, SYNCH_CASE_REPORT: join(reports, host + ".jsonl") };
    const run = (...args: string[]) => {
      const result = spawnSync("pnpm", args, { stdio: "inherit", env });
      if (result.error) throw result.error;
      if (result.signal) throw new Error(`${host} interrupted by ${result.signal}`);
      return result.status === 0;
    };
    const passed = run("test:contracts:" + host);
    const covered = run("ci:sync-coverage", host === "rust" ? "runtime" : host);
    if (!passed || !covered) failed.push(host);
  }
} finally {
  rmSync(reports, { recursive: true, force: true });
}
if (failed.length) {
  console.error("Failed contract suites: " + failed.join(", "));
  process.exitCode = 1;
}
