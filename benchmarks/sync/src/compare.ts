import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, cp, readFile, rm, symlink, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  createReport,
  generatedDirectories,
  nativeBuildArgs,
  options,
  root,
  save,
  sourceIdentity,
} from "./cli";
import { assertComparable, renderReport, successful, type Report, type Comparison } from "./report";
import { checkoutReportPath, runComparisonSample } from "./comparison-sample";

const active = new Set<ChildProcess>();
let interrupted = false;
function terminate(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
function interrupt() {
  interrupted = true;
  for (const child of active) {
    terminate(child, "SIGTERM");
    const force = setTimeout(() => terminate(child, "SIGKILL"), 15_000);
    child.once("close", () => clearTimeout(force));
  }
}

function command(
  executable: string,
  args: string[],
  cwd: string,
  input?: string,
  cleanup = false,
): Promise<string> {
  if (interrupted && !cleanup) return Promise.reject(new Error("Comparison interrupted"));
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "true" },
    });
    active.add(child);
    const deadline = setTimeout(() => terminate(child, "SIGTERM"), 20 * 60_000);
    const force = setTimeout(() => terminate(child, "SIGKILL"), 20 * 60_000 + 15_000);
    let output = "",
      errors = "";
    // Decode across chunk boundaries so multilingual patches survive git diff -> apply.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (bytes) => {
      output += bytes;
    });
    child.stderr.on("data", (bytes) => {
      errors = (errors + bytes).slice(-16_384);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      active.delete(child);
      clearTimeout(deadline);
      clearTimeout(force);
      if (code === 0) resolvePromise(output);
      else reject(new Error(`${executable} exited ${code}: ${errors || output.slice(-2000)}`));
    });
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

/** Measurement dependencies are pinned without rewriting the product lockfile. */
async function stageDefinition(checkout: string, frozen: string) {
  // Older checkouts exported the runtime and its test adapters from sync-client.
  const runtime = join(checkout, "packages/sync-runtime");
  const client = join(checkout, "packages/sync-client");
  const transport = join(checkout, "packages/sync-transport");
  const workspacePackages = new Map([
    ["@synch/sync-client", client],
    ["@synch/sync-runtime", existsSync(join(runtime, "package.json")) ? runtime : client],
    ["@synch/sync-testkit", join(checkout, "packages/sync-testkit")],
    ["@synch/vault-crypto", join(checkout, "packages/vault-crypto")],
  ]);
  // Pre-split checkouts use the harness copy for the unused injected adapter.
  if (existsSync(join(transport, "package.json")))
    workspacePackages.set("@synch/sync-transport", transport);
  for (const folder of ["benchmarks/sync", "packages/sync-testkit"]) {
    // These are isolated, owned checkouts. Remove old definitions before copying.
    await rm(join(checkout, folder), { recursive: true, force: true });
    await cp(join(frozen, folder), join(checkout, folder), { recursive: true });
    const manifest = JSON.parse(await readFile(join(frozen, folder, "package.json"), "utf8")) as {
      devDependencies: Record<string, string>;
    };
    for (const name of Object.keys(manifest.devDependencies)) {
      const link = join(checkout, folder, "node_modules", name);
      await mkdir(dirname(link), { recursive: true });
      const target =
        workspacePackages.get(name) ?? (await realpath(join(root, folder, "node_modules", name)));
      await symlink(target, link, "dir");
    }
  }
}

async function main() {
  const config = options(process.argv.slice(2), true);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const temporary = await mkdtemp(join(tmpdir(), "synch-bench-compare-"));
  const checkouts: string[] = [];
  try {
    const frozen = join(temporary, "definition");
    for (const folder of ["benchmarks/sync", "packages/sync-testkit"])
      await cp(join(root, folder), join(frozen, folder), {
        recursive: true,
        filter: (source) => !generatedDirectories.has(basename(source)),
      });
    const identities: Report["source"][] = [];
    for (const [name, ref] of [
      ["base", config.base!],
      ["candidate", config.candidate!],
    ]) {
      const working = ref === "working-tree";
      const commit = (
        await command("git", ["rev-parse", "--verify", `${working ? "HEAD" : ref}^{commit}`], root)
      ).trim();
      const checkout = join(temporary, name);
      await command("git", ["worktree", "add", "--detach", checkout, commit], root);
      checkouts.push(checkout);
      console.log(`Preparing ${name}: ${commit}${working ? " + working tree" : ""}`);
      let dirtyHash: string | null = null;
      if (working) {
        dirtyHash = (await sourceIdentity(root)).dirtyHash;
        const patch = await command("git", ["diff", "HEAD", "--binary"], root);
        if (patch) await command("git", ["apply", "--binary", "-"], checkout, patch);
        const untracked = (
          await command("git", ["ls-files", "--others", "--exclude-standard", "-z"], root)
        )
          .split("\0")
          .filter(Boolean);
        for (const file of untracked) {
          await mkdir(dirname(join(checkout, file)), { recursive: true });
          await cp(join(root, file), join(checkout, file));
        }
      }
      await command("pnpm", ["install", "--frozen-lockfile"], checkout);
      // Older revisions ship their own bindings or predate the Rust runtime.
      if (
        existsSync(join(checkout, "scripts/build-sync-wasm.mjs")) &&
        !existsSync(join(checkout, "packages/sync-runtime/src/wasm/bindings.js"))
      ) {
        await command("pnpm", ["build:wasm"], checkout);
      }
      // Snapshot source metadata before overlaying measurement-only files.
      const { createHash } = await import("node:crypto");
      identities.push({
        commit,
        dirtyHash,
        lockfile: createHash("sha256")
          .update(await readFile(join(checkout, "pnpm-lock.yaml")))
          .digest("hex"),
      });
      await stageDefinition(checkout, frozen);
      if (config.groups.some((g) => g.client === "rust-native")) {
        await command("cargo", nativeBuildArgs(checkout), checkout);
      }
    }
    const reports = await Promise.all(
      checkouts.map((checkout, i) => createReport(config, checkout, identities[i])),
    );
    if (
      config.base === config.candidate &&
      JSON.stringify(reports[0].source) !== JSON.stringify(reports[1].source)
    ) {
      throw new Error("Source changed while preparing A/A comparison");
    }
    assertComparable(reports[0], reports[1]);
    for (const [i, checkout] of checkouts.entries())
      await save(join(checkout, checkoutReportPath), reports[i]);
    const comparison: Comparison = {
      schemaVersion: 1,
      kind: "comparison",
      base: reports[0],
      candidate: reports[1],
    };
    await save(config.output, comparison);
    for (let s = 0; s < config.groups.length; s++) {
      for (let sample = -config.warmup; sample < config.iterations; sample++) {
        // Alternate the order within each sequential base/candidate pair.
        const order = (sample + config.warmup) % 2 ? [1, 0] : [0, 1];
        for (const side of order) {
          console.log(
            `${side ? "candidate" : "base"}: ${config.groups[s].client}/${config.groups[s].scenario.id}, ${sample < 0 ? "rehearsal" : `sample ${sample + 1}`}`,
          );
          const expected = {
            ...reports[side],
            options: { ...reports[side].options, iterations: 1, warmup: 0 },
            scenarios: [{ ...config.groups[s], samples: [] }],
          };
          const result = await runComparisonSample(temporary, expected, sample < 0, (output) =>
            command(
              process.execPath,
              [
                "--import",
                "tsx",
                "src/comparison-cli.ts",
                join(temporary, side ? "candidate-template" : "base-template"),
                "--server",
                config.runtime,
                "--client",
                config.groups[s].client,
                "--scenario",
                config.groups[s].scenario.id,
                "--iterations",
                "1",
                "--warmup",
                "0",
                "--output",
                output,
              ],
              join(checkouts[side], "benchmarks/sync"),
            ),
          );
          reports[side].scenarios[s].samples.push(result);
          await save(config.output, comparison);
          if (result.status === "failed") console.error(result.error);
        }
        assertComparable(reports[0], reports[1]);
        if (reports.some((r) => r.scenarios[s].samples.some((v) => v.status === "failed"))) break;
      }
    }
    console.log(renderReport(comparison));
    console.log(`Raw results: ${config.output}`);
    if (!reports.every(successful)) process.exitCode = 1;
  } finally {
    for (const checkout of checkouts.reverse())
      await command("git", ["worktree", "remove", "--force", checkout], root, undefined, true);
    await rm(temporary, { recursive: true, force: true });
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
main().catch((error) => {
  console.error(String(error));
  process.exitCode = 1;
});
