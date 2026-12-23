import { expect, it } from "bun:test";
import { createReport, options, root } from "./cli";
import { runSample } from "./runner";
import { renderReport, successful } from "./report";

async function verified(...args: string[]) {
  const config = options(["--backend", "simulation", ...args]);
  const report = await createReport(config);
  for (const { samples, client, scenario } of report.scenarios) {
    const sample = await runSample(
      root,
      report.runtime,
      scenario,
      false,
      undefined,
      undefined,
      client,
    );
    expect(sample.error).toBeNull();
    expect(sample.wallMs).toBeGreaterThan(sample.metrics!.totalMs);
    expect(sample.policy).toBeNull();
    samples.push(sample);
  }
  expect(successful(report)).toBe(true);
  expect(renderReport(report)).toContain("Virtual time");
  return report.scenarios.map((s) => s.samples[0].metrics!);
}

for (const workload of [
  "reopen",
  "initial-scan",
  "single-push",
  "single-pull",
  "initial-push",
  "initial-pull",
]) {
  it(`validates a ${workload} result from the actual Rust worker`, async () => {
    const [metrics] = await verified("--workload", workload, "--dataset", "notes-10");
    expect(metrics.virtualMs).toBeGreaterThan(0);
    expect(metrics.storeRowsRead).toBeGreaterThanOrEqual(0);
    if (workload === "reopen") expect(metrics.readBytes).toBe(0);
    if (workload.startsWith("single-")) expect(metrics.filesApplied).toBe(1);
  });
}

it("reports an interruption, then all installations over a changing link", async () => {
  const [result] = await verified(
    "--workload",
    "resume",
    "--dataset",
    "mixed",
    "--network",
    "unstable",
  );
  expect(result.interruptedAt).toBeGreaterThanOrEqual(80);
  expect(result.filesApplied).toBe(241);
});

it("executes the selected policy and keeps real and virtual durations separate", async () => {
  const args = [
    "--workload",
    "initial-push",
    "--dataset",
    "notes-1k",
    "--network",
    "mobile",
    "--memory-mib",
    "64",
  ];
  const [singles, batches] = await verified(...args, "--sweep", "batch-size=1,32");
  expect(singles.uploadRequests).toBe(1000);
  expect(batches.uploadRequests).toBeLessThan(1000);
  expect(batches.budgetBytes).toBe(64 * 1024 ** 2);
  expect(batches.virtualMs).toBeGreaterThan(1000);
});

it("isolates foreground saves from background completions", async () => {
  const [result] = await verified(
    "--workload",
    "priority",
    "--dataset",
    "notes-1k",
    "--concurrency",
    "2",
  );
  expect(result.priorityEdits).toBe(20);
  expect(result.priorityEditP95Ms).toBeGreaterThan(0);
});

it("fails a cancelled simulation without creating the Rust process", async () => {
  const { scenario } = options(["--workload", "initial-pull"]).groups[0];
  const result = await runSample(
    root,
    "simulation",
    scenario,
    false,
    AbortSignal.abort(),
    undefined,
    "simulation",
  );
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
  const metrics = await verified(
    "--workload",
    "initial-pull",
    "--dataset",
    "notes-1k",
    "--network",
    "mobile",
    "--sweep",
    "concurrency=2,4,8,16",
  );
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
