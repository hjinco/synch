import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { scenarioRecipes } from "./fixtures";
import { changedFiles, environment } from "../planning/plans";
import { workerTimeoutMs, type Scenario } from "../planning/profiles";
import type { Sample } from "../reporting/report";

export type Artifacts = { trace?: string; replay?: string };

export function artifacts(
  output: string,
  scenario: Scenario,
  iteration: number,
  traced = false,
  side: "run" | "base" | "candidate" = "run",
): Artifacts {
  const warmup = iteration < 0;
  const prefix = warmup ? side + "-warmup" : side;
  const name = `${prefix}-${scenario.id}-${warmup ? -iteration : iteration + 1}.json`;
  return {
    trace: traced && !warmup ? join(output + ".traces", name) : undefined,
    replay: scenario.plan?.fault ? join(output + ".replays", name) : undefined,
  };
}

export function simulationBinary(root: string) {
  return join(
    root,
    "target",
    "simulation",
    process.platform === "win32" ? "sync-simulation.exe" : "sync-simulation",
  );
}

function execute(
  root: string,
  input: string,
  timeout: number,
  args: string[],
  signal?: AbortSignal,
): Promise<{ output: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(simulationBinary(root), args, { cwd: root, stdio: "pipe" });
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
      if (signal?.aborted || code === null) reject(new Error(error || "Simulation interrupted"));
      else
        resolve({
          output,
          error: code === 0 ? undefined : error || "Simulation failed (exit " + code + ")",
        });
    });
    child.stdin.end(input);
  });
}

export async function simulate(
  root: string,
  scenario: Scenario,
  rehearsal: boolean,
  signal?: AbortSignal,
  { trace, replay }: Artifacts = {},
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
  const temporary = trace ? trace + "." + randomUUID() + ".tmp" : undefined;
  const recording = replay ? replay + "." + randomUUID() + ".tmp" : undefined;
  try {
    const args: string[] = [];
    if (temporary) {
      await mkdir(dirname(temporary), { recursive: true });
      args.push("--trace", temporary);
    }
    if (recording) {
      await mkdir(dirname(recording), { recursive: true });
      args.push("--record", recording, scenario.plan!.dataset);
    }
    signal?.throwIfAborted();
    const { workload, remote, concurrency, readers, batchSize, memoryMiB } = scenario.plan!;
    const entries = scenarioRecipes(scenario);
    const config = {
      workload,
      remote,
      concurrency,
      readers,
      batchSize,
      memoryMiB,
      fault: scenario.plan!.fault,
      environment: environment(scenario.plan!),
    };
    const bytes = entries.reduce((sum, e) => sum + e.size, 0);
    const changed = changedFiles(scenario, entries.length);
    const changedBytes = entries.slice(0, changed).reduce((sum, e) => sum + e.size, 0);
    const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    sample.fixture = { fingerprint, files: entries.length, bytes, changedBytes };
    const input = JSON.stringify({ config, entries });
    const fixture = performance.now() - started;
    const worker = await execute(root, input, workerTimeoutMs(scenario), args, signal);
    // The worker saves the recording before returning the original failure.
    if (replay && recording) {
      try {
        await rename(recording, replay);
        sample.replayFile = basename(replay);
      } catch (error) {
        if (!worker.error || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (worker.error) throw new Error(worker.error);
    const result = JSON.parse(worker.output) as {
      remote: string;
      trace?: Sample["trace"];
      metrics: NonNullable<Sample["metrics"]>;
      preparationMs: number;
      verificationMs: number;
      changedBytes: number;
    };
    if (result.remote !== (remote ?? "memory")) throw new Error("Simulation remote mismatch");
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
    if (trace && temporary) {
      if (!result.trace) throw new Error("Missing trace summary");
      await rename(temporary, trace);
      sample.trace = result.trace;
      sample.traceFile = basename(trace);
    }
    sample.status = "passed";
  } catch (error) {
    if (temporary) await rm(temporary, { force: true });
    if (recording) await rm(recording, { force: true });
    sample.error = String(error).slice(0, 2000);
  }
  sample.wallMs = performance.now() - started;
  return sample;
}
