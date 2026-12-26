import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { artifacts, simulate, simulationBinary } from "./simulation";
import { expect, it } from "bun:test";
import { createReport, options, root } from "../cli/main";
import { runSample } from "./runner";
import { renderReport, successful, validateReport } from "../reporting/report";

function run(...args: string[]) {
  return spawnSync(simulationBinary(root), args, { cwd: root, encoding: "utf8" });
}

async function verified(...args: string[]) {
  const config = options(["--backend", "simulation", ...args]);
  const report = await createReport(config);
  for (const { samples, client, scenario } of report.scenarios) {
    const sample = await runSample(root, report.runtime, scenario, false, undefined, undefined, client);
    expect(sample.error).toBeNull();
    expect(sample.wallMs).toBeGreaterThan(sample.metrics!.totalMs);
    expect(sample.policy).toBeNull();
    samples.push(sample);
  }
  expect(successful(report)).toBe(true);
  const markdown = renderReport(report);
  expect(markdown).toContain("Virtual time");
  if (args.includes("--fault")) expect(markdown).toContain("Fault recovery");
  expect(markdown).toContain(report.environment.remote === "api" ? "Bun API engine" : "in-memory Rust remote");
  return report.scenarios.map(s => s.samples[0].metrics!);
}

for (const workload of ["reopen", "initial-scan", "single-push", "single-pull", "initial-push", "initial-pull"]) {
  it(`validates a ${workload} result from the actual Rust worker`, async () => {
    const [metrics] = await verified("--workload", workload, "--dataset", "notes-10");
    expect(metrics.virtualMs).toBeGreaterThan(0);
    expect(metrics.storeRowsRead).toBeGreaterThanOrEqual(0);
    if (workload === "reopen") expect(metrics.readBytes).toBe(0);
    if (workload.startsWith("single-")) expect(metrics.filesApplied).toBe(1);
  });
}

it("verifies both replicas under one shared request limit", async () => {
  const [result] = await verified("--workload", "shared-pull", "--dataset", "notes-1k", "--concurrency", "2");
  expect(result.filesApplied).toBe(1000);
  expect(result.peerFilesApplied).toBe(1000);
  expect(result.scheduling!.peakHttpRequests).toBeLessThanOrEqual(2);
  expect(result.primaryPullMs).toBeGreaterThan(0);
  expect(result.peerPullMs).toBeGreaterThan(0);
});

it("uses only the primary session duration for primary throughput", async () => {
  const [sample] = await verified("--workload", "shared-pull", "--dataset", "blocks", "--network", "local",
    "--memory-mib", "32", "--concurrency", "1");
  expect(sample.primaryPullMs!).toBeLessThan(sample.peerPullMs!);
  expect(sample.effectiveMiBPerSec).toBeCloseTo(32 * 1000 / sample.primaryPullMs!, 6);
  expect(sample.filesPerSec).toBeCloseTo(1000 / sample.primaryPullMs!, 6);
});

it("saves one note during a multi-block upload", async () => {
  const [result] = await verified("--workload", "attachment-save", "--dataset", "blocks-note");
  expect(result.filesApplied).toBe(2);
  expect(result.priorityEdits).toBe(1);
  expect(result.vaultCopyBytes).toBeGreaterThan(0);
});

it("reports an interruption, then all installations over a changing link", async () => {
  const [result] = await verified("--workload", "resume", "--dataset", "mixed", "--network", "unstable");
  expect(result.interruptedAt).toBeGreaterThanOrEqual(80);
  expect(result.filesApplied).toBe(241);
});

it("executes the selected policy and keeps real and virtual durations separate", async () => {
  const args = ["--workload", "initial-push", "--dataset", "notes-1k", "--network", "mobile", "--memory-mib", "64"];
  const [singles, batches] = await verified(...args, "--sweep", "batch-size=1,32");
  expect(singles.uploadRequests).toBe(1000);
  expect(batches.uploadRequests).toBeLessThan(1000);
  expect(batches.budgetBytes).toBe(64 * 1024 ** 2);
  expect(batches.virtualMs).toBeGreaterThan(1000);
});

it("isolates foreground saves from background completions", async () => {
  const [result] = await verified("--workload", "priority", "--dataset", "notes-1k", "--concurrency", "2");
  expect(result.priorityEdits).toBe(20);
  expect(result.priorityEditP95Ms).toBeGreaterThan(0);
});

it("fails a cancelled simulation without creating the Rust process", async () => {
  const { scenario } = options(["--workload", "initial-pull"]).groups[0];
  const result = await runSample(root, "simulation", scenario, false, AbortSignal.abort(), undefined, "simulation");
  expect(result.status).toBe("failed");
  expect(result.metrics).toBeNull();
});

it("bounds the measured work of a single edit from 10 through 100k notes", async () => {
  const metrics = await verified("--suite", "scale");
  expect(metrics).toHaveLength(5);
  for (const result of metrics) {
    expect(result.filesApplied).toBe(1);
    expect(result.uploadRequests).toBe(1);
    expect(result.readBytes).toBe(metrics[0].readBytes);
    expect(result.storeRowsRead).toBe(metrics[0].storeRowsRead);
    expect(result.storeRowsWritten).toBe(metrics[0].storeRowsWritten);
  }
});

it("drives four distinct limits through the same mobile download", async () => {
  const metrics = await verified("--workload", "initial-pull", "--dataset", "notes-1k", "--network", "mobile", "--sweep", "concurrency=2,4,8,16");
  for (const [i, result] of metrics.entries()) {
    expect(result.scheduling!.peakHttpRequests).toBeGreaterThan(0);
    expect(result.scheduling!.peakHttpRequests).toBeLessThanOrEqual(2 ** (i + 1));
    expect(result.filesApplied).toBe(1000);
  }
  expect(metrics.at(-1)!.virtualMs).toBeLessThan(metrics[0].virtualMs!);
});

it("verifies the extended offline, mixed, large and interrupted fixtures", async () => {
  const [offline, move, push, pull, large, restart] = await verified("--suite", "extended");
  expect(offline.filesApplied).toBe(100);
  expect(move.filesApplied).toBe(1000);
  expect(move.uploadedBytes).toBe(0);
  for (const mixed of [push, pull]) {
    expect(mixed.firstAttachmentAppliedMs).toBeGreaterThan(0);
    expect(mixed.notesBeforeFirstAttachment).toBeGreaterThan(0);
    expect(mixed.notesBeforeFirstAttachment).toBeLessThanOrEqual(240);
  }
  expect(large.filesApplied).toBe(50_000);
  expect(restart.interruptedAt).toBeGreaterThan(0);
  expect(restart.filesApplied).toBe(1000);
});

it("pulls the same encrypted mixed fixture through both remotes", async () => {
  const args = ["--workload", "initial-pull", "--dataset", "mixed", "--network", "mobile", "--disk", "slow"];
  const [memory] = await verified(...args);
  const [api] = await verified(...args, "--remote", "api");
  expect(api.filesApplied).toBe(241);
  expect(api.firstAttachmentAppliedMs).toBeGreaterThan(0);
  expect(api.writtenBytes).toBe(memory.writtenBytes);
  expect(api.uploadRequests).toBe(0);
});

it("starts each API sample with an independent vault and excludes seed traffic", async () => {
  const results = await verified("--remote", "api", "--workload", "single-push", "--dataset", "notes-10", "--sweep", "batch-size=1,32");
  expect(results).toHaveLength(2);
  for (const result of results) {
    expect(result.filesApplied).toBe(1);
    expect(result.uploadRequests).toBe(1);
    expect(result.commitRequests).toBe(1);
    expect(result.downloadRequests).toBe(0);
  }
});

it("applies a preset and its file identically in the worker and runs all six matrix cases", async () => {
  const args = ["--workload", "initial-pull", "--dataset", "notes-10", "--sweep", "concurrency=2,4,8", "--env"];
  const matrix = await verified(...args, "desktop,mobile");
  expect(matrix).toHaveLength(6);
  const file = await verified(...args, "simulation/environments/mobile.json");
  for (const [index, sample] of file.entries()) {
    const preset = matrix[3 + index];
    for (const key of ["virtualMs", "filesApplied", "storeRowsWritten", "writtenBytes", "httpRequests", "downloadedBytes", "downloadRequests"] as const) {
      expect(sample[key]).toEqual(preset[key]);
    }
  }
});

it("exports an interrupted pull without payloads and reconciles work with the trace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-trace-"));
  try {
    const config = options(["--workload", "resume", "--dataset", "mixed", "--concurrency", "4", "--remote", "api", "--trace"]);
    const report = await createReport(config);
    const group = report.scenarios[0], scenario = group.scenario;
    const output = artifacts(join(directory, "report"), scenario, 0, true).trace!;
    const sample = await simulate(root, scenario, false, undefined, { trace: output });
    expect(sample.error).toBeNull();
    group.samples.push(sample);
    expect(successful(report)).toBe(true);
    expect(renderReport(report)).toContain("Virtual time");
    expect(sample.trace!.criticalMs).toBeGreaterThan(0);
    expect(sample.trace!.criticalMs).toBeLessThanOrEqual(sample.metrics!.virtualMs! + 1e-6);
    expect(sample.trace!.serviceMs).toBeGreaterThan(sample.trace!.criticalMs);
    expect(sample.trace!.cancelled).toBeGreaterThan(0);
    expect(renderReport(report)).toContain("Critical path");
    const pair = renderReport({ kind: "comparison", schemaVersion: 1, base: report, candidate: structuredClone(report) });
    expect(pair).toContain("Critical path");
    expect(pair).toContain(scenario.id + " | Base");
    expect(pair).toContain(scenario.id + " | Candidate");
    const invalid = structuredClone(report);
    invalid.scenarios[0].samples[0].trace!.criticalMs = sample.metrics!.virtualMs! + 1;
    expect(() => renderReport(invalid)).toThrow("Invalid");
    expect(sample.trace!.diskBusyMs).toBeGreaterThan(0);
    expect(sample.trace!.networkBusyMs).toBeGreaterThan(0);
    expect(sample.trace!.ioOverlapMs).toBeGreaterThan(0);
    const overlap = structuredClone(report);
    overlap.scenarios[0].samples[0].trace!.ioOverlapMs = sample.trace!.diskBusyMs! + 1;
    expect(() => validateReport(overlap)).toThrow("Invalid");
    const json = await readFile(output, "utf8");
    expect(json).not.toMatch(/\.md|\.bin|vault|password|token|secret|credential|content|ciphertext|[a-z0-9]{32}/i);
    type Event = { ph: string; name: string; pid: number; cat: string; args: { state: string; bytes: number; active?: number } };
    const events: Event[] = JSON.parse(json).traceEvents;
    const measured = events.filter(e => e.ph === "X" && e.cat === "measurement" && e.name !== "queued");
    expect(events.some(e => e.ph === "C" && e.name === "budget")).toBe(true);
    expect(events.some(e => e.ph === "C" && (e.args.active ?? 0) > 1)).toBe(true);
    expect(events.filter(e => e.ph === "s").length).toBeGreaterThan(0);
    expect(events.filter(e => e.ph === "s").length).toEqual(events.filter(e => e.ph === "f").length);
    expect(measured.some(e => e.pid === 2 && e.name === "api-ipc")).toBe(true);
    expect(measured.some(e => e.args.state === "cancelled")).toBe(true);
    const downloads = measured.filter(e => e.name === "download");
    expect(downloads.length).toBe(sample.metrics!.downloadRequests!);
    expect(downloads.reduce((sum, e) => sum + e.args.bytes, 0)).toBe(sample.metrics!.downloadedBytes!);
    expect(measured.filter(e => e.name === "write" && e.args.state === "completed").length).toBe(sample.metrics!.writeCalls!);
    const hostile = structuredClone(report);
    hostile.scenarios[0].samples[0].traceFile = "../stolen.json";
    expect(() => renderReport(hostile)).toThrow("Invalid");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("modifies an installed note before the second device finishes its first pull", async () => {
  for (const remote of ["memory", "api"]) {
    const [metrics] = await verified("--workload", "initial-edit", "--dataset", "notes-10", "--remote", remote);
    expect(metrics.filesApplied).toBe(10);
    expect(metrics.foregroundAt).toBeGreaterThan(0);
    expect(metrics.foregroundAt).toBeLessThan(10);
    expect(metrics.uploadRequests).toBe(1);
    expect(metrics.commitRequests).toBe(1);
  }
});

it("repeats a seeded handoff across fresh keys", async () => {
  const args = ["--env", "simulation/environments/handoff.json", "--workload", "initial-pull", "--dataset", "notes-1k"];
  const [first] = await verified(...args);
  const [repeat] = await verified(...args, "--seed", "7");
  const [different] = await verified(...args, "--seed", "8");
  expect(first.virtualMs).toBeGreaterThan(220);
  expect(repeat.virtualMs).toBe(first.virtualMs);
  expect(different.virtualMs).not.toBe(first.virtualMs);
  expect(first.filesApplied).toBe(1000);
});

it("separates host IPC from virtual server, disk and memory costs", async () => {
  for (const remote of ["memory", "api"]) {
    const [metrics] = await verified("--workload", "initial-pull", "--dataset", "notes-10", "--batch-size", "1",
      "--remote", remote, "--env", "simulation/environments/constrained.json");
    expect(metrics.peakServerRequests).toBe(1);
    expect(metrics.serverQueueMs).toBeGreaterThan(0);
    expect(metrics.serverProcessingMs).toBe(3 * metrics.serverRequests!);
    expect(metrics.serverStorageMs).toBe(7 * metrics.downloadRequests!);
    expect(metrics.modelReleasedBytes).toBe(metrics.modelAllocatedBytes);
    expect(metrics.peakModelBytes).toBeGreaterThan(32 << 20);
    expect(metrics.budgetBytes).toBe(128 << 20);
    if (remote === "api") expect(metrics.apiIpcMs).toBeGreaterThan(0);
    else expect(metrics.apiIpcMs).toBeUndefined();
  }
});

it("fires each benchmark fault at its requested boundary and fails when the trigger is missed", async () => {
  for (const [fault, work, remote, at] of [
    ["disconnect", "initial-pull", "memory", "2"], ["timeout", "single-pull", "api", "1"],
    ["disk-full", "initial-pull", "memory", "2"], ["write-failure", "single-pull", "api", "1"],
    ["upload-interrupted", "initial-push", "memory", "2"], ["lost-commit-reply", "single-push", "api", "1"],
    ["throttle", "initial-push", "api", "1"],
  ]) {
    const [metrics] = await verified("--workload", work, "--dataset", "notes-10", "--remote", remote, "--batch-size", "1",
      "--fault", fault, "--fault-at", at);
    expect(metrics.faultFired).toBe(1);
    expect(metrics.faultAtMs).toBeLessThanOrEqual(metrics.virtualMs!);
    expect(metrics.retryCount).toBe(1);
    expect(metrics.firstRecoveredFileMs!).toBeGreaterThanOrEqual(0);
    expect(metrics.firstRecoveredFileMs!).toBeLessThanOrEqual(metrics.convergenceMs!);
    expect(metrics.convergenceMs! + metrics.faultAtMs!).toBeCloseTo(metrics.virtualMs!, 6);
    expect(metrics.acceptedRevisions).toBe(work.endsWith("push") ? metrics.filesApplied : 0);
    expect(metrics.duplicateBytes).toBe(metrics.duplicateUploadBytes! + metrics.duplicateDownloadBytes!);
    if (fault === "upload-interrupted") expect(metrics.duplicateUploadBytes!).toBeGreaterThan(0);
    if (fault === "write-failure" || fault === "disk-full") expect(metrics.duplicateDownloadBytes).toBe(4128);
    if (fault === "timeout") expect(metrics.faultAtMs!).toBeGreaterThanOrEqual(30_000);
    if (fault === "throttle") expect(metrics.convergenceMs!).toBeGreaterThanOrEqual(5_000);
  }
  const { scenario } = options(["--workload", "single-pull", "--dataset", "notes-10", "--fault", "write-failure", "--fault-at", "2"]).groups[0];
  const missed = await runSample(root, "simulation", scenario, false, undefined, undefined, "simulation");
  expect(missed.status).toBe("failed");
  expect(missed.error).toContain("missed fault");
});

it("replays a lost API reply with fresh keys and rejects altered benchmark histories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-replay-"));
  try {
    const config = options(["--workload", "single-push", "--dataset", "notes-10", "--remote", "api",
      "--env", "simulation/environments/constrained.json", "--seed", "7", "--fault", "lost-commit-reply", "--trace"]);
    const report = await createReport(config);
    const { scenario, samples } = report.scenarios[0];
    const files = artifacts(join(directory, "run"), scenario, 0, true);
    const sample = await simulate(root, scenario, false, undefined, files);
    expect(sample.error).toBeNull();
    expect(sample.replayFile).toBe(basename(files.replay!));
    expect(sample.traceFile).toBe(basename(files.trace!));
    samples.push(sample);
    validateReport(report);
    const hostile = structuredClone(report);
    hostile.scenarios[0].samples[0].replayFile = "../escape.json";
    expect(() => validateReport(hostile)).toThrow();
    const text = await readFile(files.replay!, "utf8");
    expect(text).not.toMatch(/\.md|# Note|entryId|vaultKey|nonce|ciphertext|token|credentials/i);
    const recording = JSON.parse(text);
    expect(recording.version).toBe(1);
    expect(recording.config.environment.seed).toBe(7);
    expect(recording.config.environment.server.requestLimit).toBe(1);
    expect(recording.steps.slice(0, 3)).toEqual([{ setup: "local-edit" }, { action: "observe" }, { action: "push" }]);
    expect(recording.steps[3].fired.micros).toBe(Math.round(sample.metrics!.faultAtMs! * 1000));
    expect(recording.steps.slice(4, 7)).toEqual(["restart", "verify", "control"]);
    const replay = run("--replay", files.replay!);
    expect(replay.stderr).toBe("");
    expect(replay.status).toBe(0);
    const result = JSON.parse(replay.stdout);
    expect(result.metrics.filesApplied).toBe(1);
    expect(result.metrics.acceptedRevisions).toBe(1);
    expect(result.metrics.commitAttempts).toBe(2);
    expect(result.metrics.retryCount).toBe(1);
    expect(result.metrics.duplicateBytes).toBe(0);
    expect(result.metrics.virtualMs).toBe(sample.metrics!.virtualMs);
    expect(renderReport({ schemaVersion: 1, kind: "comparison", base: report, candidate: structuredClone(report) }))
      .toContain("lost-commit-reply #1");
    for (const changes of [{ faultFired: 0 }, { acceptedRevisions: 2 }, { retryCount: 0 }, { commitAttempts: 0 },
      { duplicateBytes: 1 }, { duplicateUploadBytes: 1 }, { wireUploadBytes: 0 }, { firstRecoveredFileMs: null },
      { convergenceMs: 0 }, { filesBeforeRecovery: 2 }]) {
      const altered = structuredClone(report);
      Object.assign(altered.scenarios[0].samples[0].metrics!, changes);
      expect(() => validateReport(altered)).toThrow();
    }
    const modified = join(directory, "modified.json");
    expect(run("--reduce", files.replay!, "--output", modified).stderr).toContain("passing benchmark");
    const steps = recording.steps;
    for (const changes of [steps.slice(1), [...steps, "verify"], steps.slice(0, -1),
      [...steps.slice(0, 3), { fired: { micros: 0 } }, ...steps.slice(4)]]) {
      await writeFile(modified, JSON.stringify({ ...recording, steps: changes }));
      expect(run("--replay", modified).stderr).toContain("replay diverged at benchmark step");
    }
    for (const change of [{ version: 2 }, { indices: [] }, { indices: [1] }, { indices: [0, 0] },
      { indices: [0, 10] }, { dataset: "unknown" }, { entries: [] }]) {
      await writeFile(modified, JSON.stringify({ ...recording, ...change }));
      expect(run("--replay", modified).status).toBe(1);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("retains a failed recovery and shrinks it to the file with the original edit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-reduce-"));
  try {
    const profile = join(directory, "allocation.json");
    await writeFile(profile, await readFile(join(root, "simulation/environments/allocation-failure.json")));
    const { scenario } = options(["--workload", "single-pull", "--dataset", "notes-10", "--env", profile, "--fault", "disconnect"]).groups[0];
    const files = artifacts(join(directory, "run"), scenario, 0, true);
    const failed = await simulate(root, scenario, false, undefined, files);
    expect(failed.error).toContain("allocation failed");
    expect(failed.replayFile).toBe(basename(files.replay!));
    expect(failed.traceFile).toBeUndefined();
    await rm(profile);
    const original = await readFile(files.replay!, "utf8");
    expect(JSON.parse(original).steps.at(-2)).toBe("scheduledRetry");
    const reduced = join(directory, "reduced.json");
    const result = run("--reduce", files.replay!, "--output", reduced);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ originalFiles: 10, retainedFiles: 1, reproduced: true });
    expect(run("--reduce", files.replay!, "--output", files.replay!).status).toBe(1);
    expect(await readFile(files.replay!, "utf8")).toBe(original);
    const minimal = JSON.parse(await readFile(reduced, "utf8"));
    expect(minimal.indices).toEqual([0]);
    expect(minimal.steps.at(-1)).toEqual(JSON.parse(original).steps.at(-1));
    expect(run("--replay", reduced).stderr).toContain("Reproduced benchmark failure: Simulated host buffer allocation failed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("recovers a lost commit reply with in-memory SQLite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-memory-sqlite-"));
  try {
    const output = join(directory, "run.json");
    const result = spawnSync(process.execPath, [
      "--no-env-file", "benchmarks/sync/src/cli/main.ts", "--remote", "api", "--memory-sqlite",
      "--workload", "single-push", "--dataset", "notes-10", "--fault", "lost-commit-reply", "--output", output,
    ], { cwd: root, encoding: "utf8", timeout: 110_000 });
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(await readFile(output, "utf8"));
    validateReport(report);
    if (report.kind !== "run") throw new Error("Expected a standalone simulation report");
    expect(report.environment).toMatchObject({ apiSqlite: "memory" });
    expect(successful(report)).toBe(true);
    expect(renderReport(report)).toContain("Bun API engine uses in-memory SQLite");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
