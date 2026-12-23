import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { availableParallelism, cpus, platform, arch, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  initialSync,
  selectScenarios,
  smokeIds,
  type Client,
  type Runtime,
} from "../planning/profiles";
import { plans, type PlanArgs } from "../planning/plans";
import {
  buildInputs,
  definitionSources,
  simulationBuildArgs,
  simulationSources,
} from "./simulation-build";
import { runSample } from "../runners/runner";
import { artifacts, simulationBinary } from "../runners/simulation";
import { renderReport, successful, type Report } from "../reporting/report";

export const root = fileURLToPath(new URL("../../../../", import.meta.url));
interface BenchmarkOptions {
  runtime: Runtime;
  groups: { client: Client; scenario: ReturnType<typeof selectScenarios>[number] }[];
  iterations: number;
  warmup: number;
  output: string;
  base: string | undefined;
  candidate: string | undefined;
  snapshots: boolean;
  trace?: boolean;
  memorySqlite?: boolean;
}
type Selection = PlanArgs & {
  backend?: string;
  client?: string;
  server?: string;
  runtime?: string;
};

function selection(values: Selection): Pick<BenchmarkOptions, "groups" | "runtime"> {
  if (values.runtime && values.server && values.runtime !== values.server)
    throw new Error("--runtime and --server disagree");
  const server = values.server ?? values.runtime ?? "self-host";
  const runtime = server === "node" || server === "bun" ? "self-host" : server;
  if (runtime !== "self-host" && runtime !== "cloudflare")
    throw new Error(`Unknown server: ${runtime}`);
  const custom =
    values.env !== undefined ||
    values.backend !== undefined ||
    values.workload !== undefined ||
    ["core", "extended", "scale"].includes(values.suite ?? "");
  if (custom) {
    if (values.backend && values.client) throw new Error("Choose --backend or --client");
    const backend =
      values.backend ?? values.client ?? (values.server || values.runtime ? "wasm" : "simulation");
    const client =
      backend === "wasm" || backend === "integration"
        ? "node-wasm"
        : backend === "native"
          ? "rust-native"
          : backend;
    if (client !== "simulation" && client !== "node-wasm" && client !== "rust-native")
      throw new Error(`Unknown backend: ${backend}`);
    if (client === "simulation" && (values.server || values.runtime))
      throw new Error("Simulation uses its own remote");
    const groups: BenchmarkOptions["groups"] = plans(values, client).map((scenario) => ({
      client,
      scenario,
    }));
    if (runtime === "cloudflare" && groups.every((g) => g.scenario.operation === "reconcile"))
      throw new Error("Reconcile runs locally");
    return { groups, runtime: client === "simulation" ? "simulation" : runtime };
  }
  if (
    [
      "dataset",
      "network",
      "fault",
      "fault-at",
      "seed",
      "remote",
      "disk",
      "concurrency",
      "batch-size",
      "memory-mib",
      "readers",
      "sweep",
    ].some((key) => Object.hasOwn(values, key))
  ) {
    throw new Error("Select a --workload or a planned suite to use dataset, I/O or policy options");
  }
  return { groups: legacyGroups(values, runtime), runtime };
}

export function options(args: string[], compare = false): BenchmarkOptions {
  if (args[0] === "--") args = args.slice(1);
  const { values } = parseArgs({
    args,
    options: {
      runtime: { type: "string" },
      server: { type: "string" },
      client: { type: "string" },
      suite: { type: "string" },
      fault: { type: "string" },
      "fault-at": { type: "string" },
      "memory-sqlite": { type: "boolean" },
      trace: { type: "boolean" },
      seed: { type: "string" },
      env: { type: "string" },
      backend: { type: "string" },
      workload: { type: "string" },
      dataset: { type: "string" },
      network: { type: "string" },
      remote: { type: "string" },
      disk: { type: "string" },
      concurrency: { type: "string" },
      readers: { type: "string" },
      "batch-size": { type: "string" },
      "memory-mib": { type: "string" },
      sweep: { type: "string" },
      "no-snapshot": { type: "boolean" },
      scenario: { type: "string" },
      iterations: { type: "string", default: compare ? "3" : "1" },
      warmup: { type: "string", default: "0" },
      output: {
        type: "string",
        default: resolve(root, "benchmark-results", compare ? "comparison.json" : "run.json"),
      },
      ...(compare
        ? {
            base: { type: "string" as const, default: "origin/main" },
            candidate: { type: "string" as const, default: "working-tree" },
          }
        : {}),
    },
  });
  const { runtime, groups } = selection(values);
  if (
    values["memory-sqlite"] &&
    (compare || !groups.every((g) => g.scenario.plan?.remote === "api"))
  ) {
    throw new Error("--memory-sqlite requires a standalone --remote api simulation run");
  }
  if (values.trace && runtime !== "simulation")
    throw new Error("--trace requires --backend simulation");
  const iterations = Number(values.iterations),
    warmup = Number(values.warmup);
  if (
    !Number.isInteger(iterations) ||
    iterations < 1 ||
    iterations > 100 ||
    !Number.isInteger(warmup) ||
    warmup < 0 ||
    warmup > 10
  )
    throw new Error("iterations must be 1..100; warmup must be 0..10");
  const pulls = groups
    .filter((g) => g.scenario.operation === "pull" && g.scenario.plan?.workload !== "initial-edit")
    .map((g) => g.scenario.fixture);
  const repeated = iterations + warmup > 1 || new Set(pulls).size < pulls.length;
  const snapshots =
    runtime !== "simulation" && !values["no-snapshot"] && repeated && pulls.length > 0;
  return {
    runtime,
    groups,
    memorySqlite: values["memory-sqlite"],
    iterations,
    warmup,
    snapshots,
    ...(values.trace ? { trace: true } : {}),
    output: resolve(values.output),
    base: typeof values.base === "string" ? values.base : undefined,
    candidate: typeof values.candidate === "string" ? values.candidate : undefined,
  };
}

function legacyGroups(values: Selection, runtime: Runtime) {
  const scenarios = selectScenarios(values.suite ?? "smoke", values.scenario);
  if (
    values.suite &&
    values.scenario &&
    (values.suite === "reconcile" || values.suite === "reconcile-tuning") !==
      (scenarios[0].operation === "reconcile")
  ) {
    throw new Error("Cannot mix reconcile and transfer scenarios");
  }
  if (runtime !== "self-host" && scenarios.some((s) => s.operation === "reconcile"))
    throw new Error("Reconcile runs locally with Node/Wasm");
  const local = scenarios.every((s) => s.localWork);
  const initialAll = values.suite === "initial-all" && !values.scenario;
  const supportsNative =
    local ||
    initialAll ||
    scenarios.every((s) => smokeIds.includes(s.id) || initialSync.includes(s));
  const selected = values.client ?? (supportsNative ? "all" : "node-wasm");
  if (selected !== "all" && selected !== "node-wasm" && selected !== "rust-native")
    throw new Error(`Unknown client: ${selected}`);
  if (selected !== "node-wasm" && !supportsNative)
    throw new Error(
      "Native measurements support smoke, initial-sync and local read-ahead scenarios",
    );
  const clients: Client[] = selected === "all" ? ["node-wasm", "rust-native"] : [selected];
  const groups = clients.flatMap((client) =>
    scenarios
      .filter((s) => !initialAll || client === "node-wasm" || initialSync.includes(s))
      .filter((s) => !local || (client === "rust-native") === (s.localWork === "read-ahead"))
      .map((scenario) => ({ client, scenario })),
  );
  if (groups.length === 0) throw new Error("No local scheduling scenarios for this client");
  return groups;
}
// Comparison worktrees and definition hashes must contain the same measurement inputs.
export const generatedDirectories = new Set([
  "node_modules",
  ".turbo",
  "dist",
  "benchmark-results",
]);
export function usesApiRemote(config: BenchmarkOptions) {
  return config.groups.some((group) => group.scenario.plan?.remote === "api");
}

async function definitionFingerprint(checkout: string, config: BenchmarkOptions) {
  const hash = createHash("sha256");
  async function walk(directory: string) {
    for (const entry of (await readdir(join(checkout, directory), { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (generatedDirectories.has(entry.name)) continue;
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else {
        hash.update(path);
        hash.update(await readFile(join(checkout, path)));
      }
    }
  }
  for (const folder of definitionSources) await walk(folder);
  if (config.runtime === "simulation") {
    for (const folder of simulationSources(usesApiRemote(config))) await walk(folder);
    hash.update(JSON.stringify(await buildInputs(checkout)));
  }
  return hash.digest("hex");
}
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export async function sourceIdentity(checkout: string): Promise<Report["source"]> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" });
  const dirty = git("diff", "HEAD", "--binary");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter(Boolean)
    .sort();
  const dirtyDigest = createHash("sha256").update(dirty);
  for (const path of untracked) {
    dirtyDigest.update(path);
    dirtyDigest.update(await readFile(join(checkout, path)));
  }
  return {
    commit: git("rev-parse", "HEAD").trim(),
    dirtyHash: dirty || untracked.length ? dirtyDigest.digest("hex") : null,
    lockfile: sha(await readFile(join(checkout, "pnpm-lock.yaml"))),
  };
}
export async function createReport(
  config: BenchmarkOptions,
  checkout = root,
  source?: Report["source"],
): Promise<Report> {
  const version = async (packagePath: string) =>
    (
      JSON.parse(await readFile(join(checkout, packagePath, "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
  const local = config.groups.every((g) => g.scenario.operation === "reconcile");
  const simulation = config.runtime === "simulation";
  const hasNative = simulation || config.groups.some((g) => g.client === "rust-native");
  return {
    schemaVersion: 1,
    kind: "run",
    runtime: config.runtime,
    definition: await definitionFingerprint(checkout, config),
    source: {
      ...(source ?? (await sourceIdentity(checkout))),
      ...(!local && config.runtime === "self-host"
        ? {
            server: (await import("@synch/sync-testkit/server")).selfHostTarget(checkout).runtime,
          }
        : {}),
      ...(hasNative || local
        ? {
            cargoLockfile:
              source?.cargoLockfile ?? sha(await readFile(join(checkout, "Cargo.lock"))),
          }
        : {}),
    },
    environment: {
      ...(hasNative
        ? {
            rustc: execFileSync("rustc", ["--version"], { cwd: checkout, encoding: "utf8" }).trim(),
            nativeProfile: simulation ? "simulation" : "release",
          }
        : {}),
      bun: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(),
      ...(config.groups.some((g) => g.client === "node-wasm")
        ? { node: execFileSync("node", ["--version"], { encoding: "utf8" }).trim() }
        : {}),
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      cpu: cpus()[0]?.model ?? "unknown",
      parallelism: availableParallelism(),
      ...(simulation
        ? {
            vault: "memory",
            store: "memory",
            clock: "discrete-event",
            remote: usesApiRemote(config) ? "api" : "memory",
          }
        : {
            vault: "filesystem",
            hashBackend: "client-selected",
            nativeFileAccess: "available",
            cache: "OS-uncontrolled",
            rssSampleIntervalMs: 20,
          }),
      ...(config.memorySqlite ? { apiSqlite: "memory" } : {}),
      ...(local && !simulation ? { store: "memory" } : {}),
      ...(config.runtime === "cloudflare"
        ? {
            wrangler: await version("apps/api/node_modules/wrangler"),
            config: sha(await readFile(join(checkout, "apps/api/wrangler.jsonc"))),
          }
        : {}),
    },
    options: {
      ...(config.trace ? { trace: true } : {}),
      iterations: config.iterations,
      warmup: config.warmup,
      snapshots: config.snapshots,
      isolation: simulation
        ? "fresh-process/simulation"
        : local
          ? "fresh-process/local-store"
          : "fresh-process/prepared-session",
    },
    scenarios: config.groups.map((group) => ({ ...group, samples: [] })),
  };
}
export async function save(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + ".tmp", JSON.stringify(value, null, 2) + "\n");
  await rename(path + ".tmp", path);
}
export async function runReport(
  report: Report,
  output: string,
  template?: string,
  started = performance.now(),
  buildMs = 0,
) {
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Benchmark interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let temporary: string | undefined;
  try {
    await save(output, report);
    if (
      !template &&
      (report.options.snapshots ||
        (report.runtime === "cloudflare" &&
          report.scenarios.length * (report.options.iterations + report.options.warmup) > 1))
    ) {
      temporary = await mkdtemp(join(tmpdir(), "synch-bench-run-"));
      template = join(temporary, "cloudflare-template");
    }
    for (const group of report.scenarios)
      for (let i = -report.options.warmup; i < report.options.iterations; i++) {
        if (abort.signal.aborted) break;
        console.log(
          `[${report.runtime}/${group.client}] ${group.scenario.id} ${i < 0 ? "rehearsal" : `sample ${i + 1}/${report.options.iterations}`}`,
        );
        const snapshots = template && report.options.snapshots ? template + "-seeds" : undefined;
        const files = artifacts(output, group.scenario, i, report.options.trace);
        const sample = await runSample(
          root,
          report.runtime,
          group.scenario,
          i < 0,
          abort.signal,
          template,
          group.client,
          snapshots,
          files,
        );
        group.samples.push(sample);
        await save(output, report);
        if (sample.status === "failed") {
          console.error(sample.error);
          break;
        }
      }
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
  report.timings = { buildMs, wallMs: performance.now() - started };
  await save(output, report);
  console.log(renderReport(report));
  console.log(`Raw results: ${output}`);
  if (!successful(report) || abort.signal.aborted) process.exitCode = 1;
}
export function nativeBuildArgs(checkout: string) {
  const args = [
    "--release",
    "--locked",
    "--target-dir",
    join(checkout, "target"),
    "-p",
    "sync-native",
    "--example",
    "sync-benchmark-worker",
  ];
  // Older comparison checkouts do not have the local policy API.
  const memory = join(checkout, "crates/sync-resources/src/memory");
  if (existsSync(join(memory, "tuning.rs"))) {
    const legacyProfile = !existsSync(join(memory, "profile.rs"));
    return [
      "rustc",
      ...args,
      "--",
      "--check-cfg=cfg(synch_local_tuning)",
      "--cfg=synch_local_tuning",
      "--check-cfg=cfg(synch_legacy_profile)",
      ...(legacyProfile ? ["--cfg=synch_legacy_profile"] : []),
    ];
  }
  if (existsSync(join(checkout, "crates/sync-vault-store/Cargo.toml"))) return ["build", ...args];
  // Select the old import only for the worker. Both checkouts must hash the same definition.
  return [
    "rustc",
    ...args,
    "--",
    "--check-cfg=cfg(synch_legacy_store)",
    "--cfg=synch_legacy_store",
  ];
}

export function parseCommand(args: string[], compare = false) {
  if (args[0] === "--") args = args.slice(1);
  if (compare || (args[0] !== "--replay" && args[0] !== "--reduce"))
    return { config: options(args, compare) };
  if (args[0] === "--replay" && args.length === 2 && args[1])
    return { replay: ["--replay", resolve(args[1])] };
  if (args[0] === "--reduce" && args.length === 4 && args[1] && args[2] === "--output" && args[3]) {
    return { replay: ["--reduce", resolve(args[1]), "--output", resolve(args[3])] };
  }
  throw new Error("Use --replay FILE or --reduce FILE --output NEW_FILE");
}

async function main() {
  const started = performance.now();
  const { replay, config } = parseCommand(process.argv.slice(2));
  if (replay) {
    execFileSync("cargo", simulationBuildArgs(root), { cwd: root, stdio: "inherit" });
    execFileSync(simulationBinary(root), replay, { cwd: root, stdio: "inherit" });
    return;
  }
  const buildStart = performance.now();
  if (config.runtime === "simulation") {
    execFileSync("cargo", simulationBuildArgs(root), { cwd: root, stdio: "inherit" });
  } else if (config.groups.some((g) => g.client === "rust-native")) {
    execFileSync("cargo", nativeBuildArgs(root), { cwd: root, stdio: "inherit" });
  }
  if (config.memorySqlite) process.env.SYNCH_SIMULATION_MEMORY_SQLITE = "1";
  const buildMs = performance.now() - buildStart;
  await runReport(await createReport(config), config.output, undefined, started, buildMs);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(String(error));
    process.exitCode = 1;
  });
}
