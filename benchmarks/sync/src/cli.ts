import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { availableParallelism, cpus, platform, arch, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { selfHostTarget } from "@synch/sync-testkit/server";
import { initialSync, selectScenarios, smokeIds, type Client, type Runtime } from "./profiles";
import { runSample } from "./runner";
import { renderReport, successful, type Report } from "./report";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
interface BenchmarkOptions {
  runtime: Runtime;
  groups: { client: Client; scenario: ReturnType<typeof selectScenarios>[number] }[];
  iterations: number;
  warmup: number;
  output: string;
  base: string | undefined;
  candidate: string | undefined;
}
export function options(args: string[], compare = false): BenchmarkOptions {
  if (args[0] === "--") args = args.slice(1);
  const { values } = parseArgs({ args, options: {
    runtime: { type: "string" }, server: { type: "string" }, client: { type: "string" }, suite: { type: "string" },
    scenario: { type: "string" }, iterations: { type: "string", default: compare ? "3" : "1" }, warmup: { type: "string", default: "0" },
    output: { type: "string", default: resolve(root, "benchmark-results", compare ? "comparison.json" : "run.json") },
    ...(compare ? { base: { type: "string" as const, default: "origin/main" }, candidate: { type: "string" as const, default: "working-tree" } } : {}),
  } });
  if (values.runtime && values.server && values.runtime !== values.server) throw new Error("--runtime and --server disagree");
  const server = values.server ?? values.runtime ?? "self-host";
  const runtime = server === "node" || server === "bun" ? "self-host" : server;
  if (runtime !== "self-host" && runtime !== "cloudflare") throw new Error(`Unknown server: ${runtime}`);
  const scenarios = selectScenarios(values.suite ?? "smoke", values.scenario);
  if (values.suite && values.scenario && (values.suite === "reconcile" || values.suite === "reconcile-tuning") !== (scenarios[0].operation === "reconcile")) {
    throw new Error("Cannot mix reconcile and transfer scenarios");
  }
  if (runtime !== "self-host" && scenarios.some(s => s.operation === "reconcile")) throw new Error("Reconcile runs locally with Node/Wasm");
  const local = scenarios.every(s => s.localWork);
  const initialAll = values.suite === "initial-all" && !values.scenario;
  const supportsNative = local || initialAll || scenarios.every(s => smokeIds.includes(s.id) || initialSync.includes(s));
  const selected = values.client ?? (supportsNative ? "all" : "node-wasm");
  if (selected !== "all" && selected !== "node-wasm" && selected !== "rust-native") throw new Error(`Unknown client: ${selected}`);
  if (selected !== "node-wasm" && !supportsNative) throw new Error("Native measurements support smoke, initial-sync and local read-ahead scenarios");
  const clients: Client[] = selected === "all" ? ["node-wasm", "rust-native"] : [selected];
  const groups = clients.flatMap(client => scenarios
    .filter(s => !initialAll || client === "node-wasm" || initialSync.includes(s))
    .filter(s => !local || (client === "rust-native") === (s.localWork === "read-ahead"))
    .map(scenario => ({ client, scenario })));
  if (groups.length === 0) throw new Error("No local scheduling scenarios for this client");
  const iterations = Number(values.iterations), warmup = Number(values.warmup);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100 || !Number.isInteger(warmup) || warmup < 0 || warmup > 10) throw new Error("iterations must be 1..100; warmup must be 0..10");
  return { runtime, groups, iterations, warmup, output: resolve(values.output), base: typeof values.base === "string" ? values.base : undefined, candidate: typeof values.candidate === "string" ? values.candidate : undefined };
}
// Comparison worktrees and definition hashes must contain the same measurement inputs.
export const generatedDirectories = new Set(["node_modules", "dist", "benchmark-results"]);
async function definitionFingerprint(checkout: string) {
  const hash = createHash("sha256");
  async function walk(directory: string) {
    for (const entry of (await readdir(join(checkout, directory), { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      if (generatedDirectories.has(entry.name)) continue;
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else { hash.update(path); hash.update(await readFile(join(checkout, path))); }
    }
  }
  await walk("benchmarks/sync"); await walk("packages/sync-testkit");
  return hash.digest("hex");
}
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export async function sourceIdentity(checkout: string): Promise<Report["source"]> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" });
  const dirty = git("diff", "HEAD", "--binary");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean).sort();
  const dirtyDigest = createHash("sha256").update(dirty);
  for (const path of untracked) { dirtyDigest.update(path); dirtyDigest.update(await readFile(join(checkout, path))); }
  return { commit: git("rev-parse", "HEAD").trim(), dirtyHash: dirty || untracked.length ? dirtyDigest.digest("hex") : null, lockfile: sha(await readFile(join(checkout, "pnpm-lock.yaml"))) };
}
export async function createReport(config: BenchmarkOptions, checkout = root, source?: Report["source"]): Promise<Report> {
  const version = async (packagePath: string) => (JSON.parse(await readFile(join(checkout, packagePath, "package.json"), "utf8")) as { version: string }).version;
  const local = config.groups.every(g => g.scenario.operation === "reconcile");
  const hasNative = config.groups.some(g => g.client === "rust-native");
  return {
    schemaVersion: 1, kind: "run", runtime: config.runtime, definition: await definitionFingerprint(checkout),
    source: {
      ...(source ?? await sourceIdentity(checkout)),
      ...(!local && config.runtime === "self-host" ? {
        server: selfHostTarget(checkout).runtime,
      } : {}),
      ...(hasNative || local ? { cargoLockfile: sha(await readFile(join(checkout, "Cargo.lock"))) } : {}),
    },
    environment: {
      ...(hasNative ? { rustc: execFileSync("rustc", ["--version"], { cwd: checkout, encoding: "utf8" }).trim(), nativeProfile: "release" } : {}),
      node: process.version, platform: platform(), arch: arch(), osRelease: release(), cpu: cpus()[0]?.model ?? "unknown", parallelism: availableParallelism(), vault: "filesystem", hashBackend: "client-selected", nativeFileAccess: "available", cache: "OS-uncontrolled", rssSampleIntervalMs: 20,
      ...(local ? { store: "memory" } : config.runtime === "cloudflare"
        ? { wrangler: await version("apps/api/node_modules/wrangler"), config: sha(await readFile(join(checkout, "apps/api/wrangler.jsonc"))) }
        : { bun: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim() }),
    },
    options: { iterations: config.iterations, warmup: config.warmup, isolation: local ? "fresh-process/local-store" : "fresh-process/prepared-session" },
    scenarios: config.groups.map(group => ({ ...group, samples: [] })),
  };
}
export async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + ".tmp", JSON.stringify(value, null, 2) + "\n");
  await rename(path + ".tmp", path);
}
export async function runReport(report: Report, output: string, template?: string) {
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Benchmark interrupted"));
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  await save(output, report);
  let temporary: string | undefined;
  try {
    if (!template && report.runtime === "cloudflare" && report.scenarios.length * (report.options.iterations + report.options.warmup) > 1) {
      temporary = await mkdtemp(join(tmpdir(), "synch-bench-run-"));
      template = join(temporary, "cloudflare-template");
    }
    for (const group of report.scenarios) for (let i = -report.options.warmup; i < report.options.iterations; i++) {
      if (abort.signal.aborted) break;
      console.log(`[${report.runtime}/${group.client}] ${group.scenario.id} ${i < 0 ? "rehearsal" : `sample ${i+1}/${report.options.iterations}`}`);
      const sample = await runSample(root, report.runtime, group.scenario, i < 0, abort.signal, template, group.client);
      group.samples.push(sample);
      await save(output, report);
      if (sample.status === "failed") { console.error(sample.error); break; }
    }
    console.log(renderReport(report));
    console.log(`Raw results: ${output}`);
    if (!successful(report) || abort.signal.aborted) process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
export function nativeBuildArgs(checkout: string) {
  const args = ["--release", "--locked", "--target-dir", join(checkout, "target"),
    "-p", "sync-native", "--example", "sync-benchmark-worker"];
  // Older comparison checkouts do not have the local policy API.
  const memory = join(checkout, "crates/sync-resources/src/memory");
  if (existsSync(join(memory, "tuning.rs"))) {
    const legacyProfile = !existsSync(join(memory, "profile.rs"));
    return ["rustc", ...args, "--", "--check-cfg=cfg(synch_local_tuning)", "--cfg=synch_local_tuning",
      "--check-cfg=cfg(synch_legacy_profile)", ...(legacyProfile ? ["--cfg=synch_legacy_profile"] : [])];
  }
  if (existsSync(join(checkout, "crates/sync-vault-store/Cargo.toml"))) return ["build", ...args];
  // Select the old import only for the worker. Both checkouts must hash the same definition.
  return ["rustc", ...args, "--", "--check-cfg=cfg(synch_legacy_store)", "--cfg=synch_legacy_store"];
}

async function main() {
  const config = options(process.argv.slice(2));
  if (config.groups.some(g => g.client === "rust-native")) {
    execFileSync("cargo", nativeBuildArgs(root), { cwd: root, stdio: "inherit" });
  }
  await runReport(await createReport(config), config.output);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(String(error)); process.exitCode = 1; });
}
