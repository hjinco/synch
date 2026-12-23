import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { scenarioRecipes } from "./fixtures";
import { changedFiles, environment } from "./plans";
import { workerTimeoutMs, type Scenario } from "./profiles";
import type { Sample } from "./report";

function execute(
  root: string,
  input: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const executable = process.platform === "win32" ? "sync-simulation.exe" : "sync-simulation";
    const child = spawn(join(root, "target", "simulation", executable), [], {
      cwd: root,
      stdio: "pipe",
    });
    let output = "",
      error = "";
    const abort = () => child.kill("SIGKILL");
    const timer = setTimeout(abort, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.length > 128 * 1024) abort();
    });
    child.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(-2000);
    });
    child.stdin.on("error", (e) => {
      error += e.message;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (code === 0 && !signal?.aborted) resolve(output);
      else reject(new Error(error || `Simulation failed or interrupted (exit ${code})`));
    });
    child.stdin.end(input);
  });
}

export async function simulate(
  root: string,
  scenario: Scenario,
  rehearsal: boolean,
  signal?: AbortSignal,
): Promise<Sample> {
  const started = performance.now();
  const sample: Sample = {
    status: "failed",
    rehearsal,
    fixture: null,
    policy: null,
    error: null,
    preparationMs: 0,
    verificationMs: 0,
    metrics: null,
  };
  try {
    signal?.throwIfAborted();
    const { workload, concurrency, readers, batchSize, memoryMiB } = scenario.plan!;
    const entries = scenarioRecipes(scenario);
    const config = {
      workload,
      concurrency,
      readers,
      batchSize,
      memoryMiB,
      environment: environment(scenario.plan!),
    };
    const bytes = entries.reduce((sum, e) => sum + e.size, 0);
    const changed = changedFiles(scenario, entries.length);
    const changedBytes = entries.slice(0, changed).reduce((sum, e) => sum + e.size, 0);
    const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    sample.fixture = { fingerprint, files: entries.length, bytes, changedBytes };
    const input = JSON.stringify({ config, entries });
    const fixture = performance.now() - started;
    const result = JSON.parse(await execute(root, input, workerTimeoutMs(scenario), signal)) as {
      metrics: NonNullable<Sample["metrics"]>;
      preparationMs: number;
      verificationMs: number;
      changedBytes: number;
    };
    if (result.changedBytes !== changedBytes) throw new Error("Simulation fixture mismatch");
    const { metrics } = result;
    const seconds = metrics.virtualMs! / 1000;
    const scan = scenario.operation === "reconcile";
    if (seconds > 0) {
      metrics.filesPerSec = (scan ? entries.length : metrics.filesApplied) / seconds;
      metrics.effectiveMiBPerSec = (scan ? metrics.readBytes! : changedBytes) / 1024 ** 2 / seconds;
    }
    sample.metrics = metrics;
    const preparation =
      workload === "initial-push" || workload === "priority" ? "clientQueue" : "seed";
    sample.preparationPhasesMs = { fixture, [preparation]: result.preparationMs };
    sample.preparationMs = fixture + result.preparationMs;
    sample.verificationMs = result.verificationMs;
    sample.status = "passed";
  } catch (error) {
    sample.error = String(error).slice(0, 2000);
  }
  sample.wallMs = performance.now() - started;
  return sample;
}
