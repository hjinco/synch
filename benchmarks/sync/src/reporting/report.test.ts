import { describe, expect, it } from "bun:test";
import {
  median,
  assertComparable,
  validateReport,
  renderReport,
  successful,
  type Report,
} from "./report";
import { scenarios, selectScenarios } from "../planning/profiles";
import { options } from "../cli/main";
import { SyncMetrics } from "../measurement/metrics";
function report(): Report {
  return {
    schemaVersion: 1,
    kind: "run",
    runtime: "self-host",
    definition: "a".repeat(64),
    source: { commit: "b".repeat(40), dirtyHash: null, lockfile: "c".repeat(64) },
    environment: { node: "v24" },
    options: { iterations: 1, warmup: 0, isolation: "fresh-process/prepared-session" },
    scenarios: [
      {
        scenario: scenarios[0],
        samples: [
          {
            rehearsal: false,
            status: "passed",
            error: null,
            preparationMs: 10,
            verificationMs: 5,
            fixture: { fingerprint: "d".repeat(64), files: 1, bytes: 100, changedBytes: 100 },
            policy: { storageLimitBytes: 0 },
            metrics: {
              ...new SyncMetrics().snapshot(),
              totalMs: 100,
              pageRequests: 1,
              downloadRequests: 1,
              downloadedBytes: 100,
            },
          },
        ],
      },
    ],
  };
}
describe("durable comparison results", () => {
  it("checks HTTP handoffs against the sample duration and the dispatch span", () => {
    const run = report();
    const metrics = run.scenarios[0].samples[0].metrics!;
    const valid = {
      uploadRequests: 3,
      firstUploadDispatchMs: 20,
      lastUploadDispatchMs: 70,
      uploadDispatchGapP95Ms: 35,
      uploadDispatchGapMaxMs: 35,
    };
    Object.assign(metrics, valid);
    validateReport(run);
    for (const change of [
      { firstUploadDispatchMs: null },
      { firstUploadDispatchMs: 75 },
      { lastUploadDispatchMs: 101 },
      { uploadDispatchGapMaxMs: 51 },
      { uploadDispatchGapP95Ms: 36 },
      { uploadRequests: 1 },
    ]) {
      Object.assign(metrics, valid, change);
      expect(() => validateReport(run)).toThrow("Invalid");
    }
  });

  it("defaults to both smoke clients on the self-hosted API and preserves explicit server selection", () => {
    expect(options([])).toMatchObject({ runtime: "self-host", iterations: 1 });
    expect(options([], true).iterations).toBe(3);
    expect(options([]).groups.map((g) => [g.client, g.scenario.id])).toEqual([
      ["node-wasm", "pull-notes-no-delay"],
      ["node-wasm", "push-mixed-no-delay"],
      ["rust-native", "pull-notes-no-delay"],
      ["rust-native", "push-mixed-no-delay"],
    ]);
    expect(options(["--runtime", "cloudflare"]).runtime).toBe("cloudflare");
    expect(() => options(["--client", "all", "--suite", "bandwidth"])).toThrow("smoke");
  });

  it("requires scheduling measurements for adaptive transfers", () => {
    const workloads = selectScenarios("scheduling");
    expect(workloads.map((s) => s.operation)).toEqual(["push", "pull"]);
    for (const scenario of workloads) {
      const run = report();
      run.scenarios[0].scenario = scenario;
      expect(() => validateReport(run)).toThrow("Invalid");
    }
  });

  it("keys comparison groups by client and requires smoke milestones", () => {
    const value = report();
    const group = value.scenarios[0];
    group.scenario = selectScenarios("smoke")[0];
    group.client = "node-wasm";
    group.samples[0].metrics!.firstNoteAppliedMs = 10;
    group.samples[0].metrics!.filesApplied = 1;
    value.scenarios.push({ ...group, client: "rust-native" });
    validateReport(value);
    const other = structuredClone(value);
    other.scenarios.reverse();
    expect(() => assertComparable(value, other)).toThrow("scenarios");
    group.samples[0].metrics!.firstNoteAppliedMs = null;
    expect(() => validateReport(value)).toThrow("Invalid");
  });

  it("rejects changed workload, runtime, definition and fixture semantics", () => {
    for (const mutate of [
      (r: Report) => {
        r.runtime = "cloudflare";
      },
      (r: Report) => {
        r.definition = "e".repeat(64);
      },
      (r: Report) => {
        r.scenarios[0].scenario.pageDelayMs = 40;
      },
      (r: Report) => {
        r.scenarios[0].samples[0].fixture!.bytes++;
      },
    ]) {
      const base = structuredClone(report()),
        candidate = structuredClone(base);
      mutate(candidate);
      expect(() => assertComparable(base, candidate)).toThrow("Incompatible");
    }
  });
  it("validates bandwidth schedules and rejects comparisons with different capacities", () => {
    const base = structuredClone(report());
    base.scenarios[0].scenario.bandwidth = [{ afterMs: 0, bytesPerSecond: 1024 }];
    expect(() => validateReport(base)).not.toThrow();
    const candidate = structuredClone(base);
    candidate.scenarios[0].scenario.bandwidth![0].bytesPerSecond *= 2;
    expect(() => assertComparable(base, candidate)).toThrow("Incompatible");
    candidate.scenarios[0].scenario.bandwidth![0].bytesPerSecond = 0;
    expect(() => validateReport(candidate)).toThrow();
  });
  it("reads older reports and validates optional preparation phase durations", () => {
    const value = report();
    validateReport(value);
    const sample = value.scenarios[0].samples[0];
    sample.preparationPhasesMs = { clientConnect: 0, server: 3 };
    validateReport(value);
    sample.preparationPhasesMs.server = -1;
    expect(() => validateReport(value)).toThrow();
  });
  it("renders comparisons with optional scheduling peaks and stage timings", () => {
    const base = report(),
      candidate = report();
    const metrics = candidate.scenarios[0].samples[0].metrics!;
    const scheduling = {
      peakCpuJobs: 1,
      peakDiskReads: 1,
      peakHttpRequests: 3,
      peakBulkHttpRequests: 2,
      peakBulkPayloads: 2,
      peakProtectedPayloads: 1,
      peakWaitingPayloads: 0,
      targetChanges: 3,
    };
    const timing = { calls: 1, waitMs: 0, serviceMs: 1.25 };
    const stageTimings = { cpu: timing, disk: timing, readAndHash: timing, http: timing };
    metrics.scheduling = scheduling;
    validateReport(candidate);
    delete metrics.scheduling;
    metrics.stageTimings = stageTimings;
    validateReport(candidate);
    metrics.scheduling = scheduling;
    expect(() =>
      renderReport({ schemaVersion: 1, kind: "comparison", base, candidate }),
    ).not.toThrow();

    candidate.scenarios[0].scenario = selectScenarios("scheduling")[0];
    Object.assign(metrics, {
      effectiveMiBPerSec: 4,
      noteAppliedP95Ms: 90,
      peakChargedBytes: 2 ** 20,
    });
    expect(renderReport(candidate)).toContain(
      "| push-mixed-adaptive | Run | 4.0 | 90.0 | 1.0 | 0.0 | 3.0 | 3.0 |",
    );
    const archived = structuredClone(candidate);
    const group = archived.scenarios[0];
    Object.assign(group.scenario, { scheduler: "adaptive" });
    expect(renderReport(archived)).toContain("push-mixed-adaptive");
    Object.assign(group.scenario, { id: "push-mixed-fixed", scheduler: "fixed" });
    expect(() => validateReport(archived)).toThrow("Invalid");
    group.samples[0].metrics!.scheduling!.targetChanges = 0;
    expect(renderReport(archived)).toContain("| push-mixed-fixed | Run |");
    expect(() => selectScenarios("scheduling", "push-mixed-fixed")).toThrow("Unknown scenario");

    const invalidWorkload = structuredClone(candidate);
    invalidWorkload.scenarios[0].scenario.operation = "pull";
    expect(() => validateReport(invalidWorkload)).toThrow("Invalid");

    for (const invalid of [
      { scheduling: {} },
      { scheduling: null },
      { scheduling: { ...scheduling, path: "private" } },
      { scheduling: { ...scheduling, peakCpuJobs: -1 } },
      { scheduling: { ...scheduling, targetChanges: 0.5 } },
      { stageTimings: { cpu: timing } },
      { stageTimings: { ...stageTimings, extra: timing } },
      { stageTimings: { ...stageTimings, disk: [] } },
      { stageTimings: { ...stageTimings, cpu: { ...timing, waitMs: Infinity } } },
      { stageTimings: { ...stageTimings, http: { ...timing, calls: null } } },
      { stageTimings: { ...stageTimings, readAndHash: { ...timing, name: "private" } } },
      { unknown: scheduling },
    ]) {
      const value = report();
      Object.assign(value.scenarios[0].samples[0].metrics!, invalid);
      expect(() => validateReport(value)).toThrow("Invalid sync benchmark report");
    }
  });
  it("retains failures without claiming a speedup from remaining samples", () => {
    const base = structuredClone(report()),
      candidate = structuredClone(base);
    candidate.options.iterations = base.options.iterations = 2;
    candidate.scenarios[0].samples.push({
      ...candidate.scenarios[0].samples[0],
      status: "failed",
      metrics: null,
      error: "failure",
    });
    expect(successful(candidate)).toBe(false);
    const text = renderReport({ schemaVersion: 1, kind: "comparison", base, candidate });
    expect(text).toContain("failed/incomplete");
    expect(text).not.toContain("0.0%");
  });
  it("rejects non-finite measurements and Markdown injection in artifact identifiers", () => {
    const value = structuredClone(report());
    value.scenarios[0].samples[0].metrics!.totalMs = NaN;
    expect(() => validateReport(value)).toThrow();
    value.scenarios[0].samples[0].metrics!.totalMs = 100;
    value.scenarios[0].scenario.id = "[click](https://example.com)";
    expect(() => validateReport(value)).toThrow();
  });
  it("rejects malformed records and arrays at report boundaries", () => {
    for (const value of [
      null,
      [],
      { ...report(), source: [] },
      { ...report(), environment: [] },
      { ...report(), scenarios: [null] },
      { ...report(), scenarios: [{ scenario: scenarios[0], samples: [null] }] },
      {
        ...report(),
        scenarios: [{ scenario: { ...scenarios[0], bandwidth: [null] }, samples: [] }],
      },
    ])
      expect(() => validateReport(value)).toThrow("Invalid sync benchmark report");
  });
  it("reports scan and transfer memory separately for the opt-in large attachment suite", () => {
    const memory = selectScenarios("memory");
    expect(memory.map((s) => s.id)).toEqual([
      "push-large",
      "pull-large",
      "push-large-batch",
      "pull-large-batch",
    ]);
    expect(selectScenarios("full")).not.toContain(memory[0]);
    const value = report();
    const sample = value.scenarios[0].samples[0];
    Object.assign(sample.metrics!, {
      scanPeakRssBytes: 8 * 1024 ** 2,
      scanPeakArrayBuffersBytes: 4 * 1024 ** 2,
      peakSampledRssBytes: 64 * 1024 ** 2,
      peakArrayBuffersBytes: 32 * 1024 ** 2,
    });
    value.scenarios = memory.map((scenario) => ({ scenario, samples: [sample] }));
    expect(renderReport(value)).toContain("| push-large | Run | 8.0 | 4.0 | 64.0 | 32.0 |");
    expect(renderReport(value)).toContain("| pull-large | Run | — | — | 64.0 | 32.0 |");
  });
  it("summarizes runs with a median and no invented run-level p95", () => {
    expect(median([30, 10, 20, 40])).toBe(25);
    expect(median([])).toBeNull();
    expect(successful(report())).toBe(true);
  });
});

describe("offline reconcile results", () => {
  function offline(id = "initial-notes-1k") {
    const value = report();
    value.options.isolation = "fresh-process/local-store";
    const group = value.scenarios[0];
    group.client = "node-wasm";
    group.scenario = selectScenarios("reconcile", id)[0];
    const sample = group.samples[0];
    sample.policy = null;
    const reopen = id === "reopen-unchanged-10k";
    const files = id.endsWith("10k") ? 10000 : 1000;
    const changed = reopen ? 0 : files;
    sample.fixture = {
      fingerprint: "d".repeat(64),
      files,
      bytes: files * 4096,
      changedBytes: changed * 4096,
    };
    sample.metrics = {
      totalMs: 100,
      filesApplied: 0,
      filesScanned: files,
      filesQueuedForUpsert: changed,
      filesQueuedForDelete: 0,
      listMs: 10,
      readCalls: changed,
      statCalls: files,
      readBytes: changed * 4096,
      storeTransactions: reopen ? 0 : 2,
      storeRowsWritten: changed,
      storeWriteMs: reopen ? 0 : 5,
      sampledRssIncreaseBytes: 1024 ** 2,
      maxEventLoopDelayMs: 6,
      filesPerSec: files * 10,
      effectiveMiBPerSec: (changed * 4096 * 10) / 1024 ** 2,
    };
    return value;
  }
  it("renders local phase and resource medians, excluding rehearsals and allowing older engines", () => {
    const base = offline();
    const group = base.scenarios[0];
    base.options.warmup = 1;
    const rehearsal = structuredClone(group.samples[0]);
    rehearsal.rehearsal = true;
    rehearsal.metrics!.listMs = 80;
    group.samples.unshift(rehearsal);
    const candidate = structuredClone(base);
    Object.assign(candidate.scenarios[0].samples[1].metrics!, {
      totalMs: 80,
      loadEntriesMs: 1,
      selectionMs: 2,
      hashingMs: 30,
      prepareChangesMs: 20,
      commitMs: 15,
    });
    const text = renderReport({ schemaVersion: 1, kind: "comparison", base, candidate });
    expect(text).toContain("-20.0%");
    expect(text).toContain("| initial-notes-1k | Base | 10.0 | — | — | — | — | — | — | 5.0 |");
    expect(text).toContain(
      "| initial-notes-1k | Candidate | 10.0 | 1.0 | 2.0 | 30.0 | 20.0 | 15.0 | 2.0 | 5.0 |",
    );
    expect(text).not.toContain("First note event");
    expect(renderReport(offline("reopen-unchanged-10k"))).toContain(
      "| Run | 100000.0 | 0.0 | 0.0 |",
    );
  });
  it("checks tuning limits and reports overlapping scan latencies separately", () => {
    const report = offline("initial-notes-10k");
    const group = report.scenarios[0];
    const [scenario] = selectScenarios("reconcile-tuning");
    group.scenario = structuredClone(scenario);
    const metrics = group.samples[0].metrics!;
    metrics.readSumMs = 250;
    expect(() => validateReport(report)).toThrow();
    Object.assign(metrics, { preStatSumMs: 60, postStatSumMs: 40, digestSumMs: 200 });
    expect(renderReport(report)).toContain(
      `| ${scenario.id} | Run | 60.0 | 250.0 | 200.0 | 40.0 |`,
    );
    group.scenario.widths!.hash++;
    expect(() => validateReport(report)).toThrow();
  });

  it("takes the median of residuals computed from each sample", () => {
    const value = offline();
    const group = value.scenarios[0];
    const sample = group.samples[0];
    group.samples = [
      [100, 75],
      [120, 80],
      [200, 60],
    ].map(([totalMs, hashingMs]) => ({
      ...sample,
      metrics: {
        ...sample.metrics!,
        totalMs,
        hashingMs,
        loadEntriesMs: 1,
        selectionMs: 2,
        prepareChangesMs: 3,
        commitMs: 10,
      },
    }));
    value.options.iterations = 3;
    // Residuals are 0 (clamped), 14 and 114. Subtracting medians would give 19.
    expect(renderReport(value)).toContain("| 75.0 | 3.0 | 10.0 | 14.0 | 5.0 |");
    group.samples.length = 1;
    value.options.iterations = 1;
    expect(renderReport(value)).toContain("| 75.0 | 3.0 | 10.0 | 0.0 | 5.0 |");
  });
  it("rejects mixed server semantics, incomplete scans and invalid phase metrics", () => {
    for (const mutate of [
      (r: Report) => {
        r.runtime = "cloudflare";
      },
      (r: Report) => {
        r.options.isolation = "fresh-process/prepared-session";
      },
      (r: Report) => {
        r.scenarios[0].client = "rust-native";
      },
      (r: Report) => {
        r.scenarios[0].samples[0].metrics!.filesQueuedForUpsert = 0;
      },
      (r: Report) => {
        r.scenarios[0].samples[0].metrics!.filesQueuedForDelete = 1;
      },
      (r: Report) => {
        delete r.scenarios[0].samples[0].metrics!.listMs;
      },
      (r: Report) => {
        r.scenarios[0].samples[0].metrics!.commitMs = Infinity;
      },
    ]) {
      const value = offline();
      mutate(value);
      expect(() => validateReport(value)).toThrow("Invalid");
    }
    const transfer = report();
    transfer.scenarios[0].samples[0].policy = null;
    expect(() => validateReport(transfer)).toThrow("Invalid");
  });
});

it("isolates local work experiments by client and validates aggregate counters", () => {
  const groups = options(["--suite", "local"]).groups;
  expect(groups.map((g) => g.client)).toEqual([...Array(3).fill("node-wasm"), "rust-native"]);
  expect(() =>
    options(["--scenario", "local-read-ahead-adaptive", "--client", "node-wasm"]),
  ).toThrow("No local");
  for (const group of groups) {
    const run = report();
    run.scenarios[0] = { ...group, samples: run.scenarios[0].samples };
    const metrics = run.scenarios[0].samples[0].metrics!;
    const local = {
      scanFiles: 1,
      scanBytes: 100,
      scanReadMs: 5,
      scanDigestMs: 3,
      cpuChanges: 0,
      diskChanges: 0,
    };
    const planning = {
      calls: 1,
      bytes: 100,
      discardedBytes: 0,
      peakReadBytes: 100,
      windowChanges: 0,
    };
    Object.assign(metrics, {
      local,
      filesApplied: 1,
      scanMs: 20,
      maxEventLoopDelayMs: 2,
      noteAppliedP95Ms: 90,
      peakChargedBytes: 1024 ** 2,
      scheduling: {
        peakCpuJobs: 1,
        peakDiskReads: 2,
        peakHttpRequests: 2,
        peakBulkHttpRequests: 1,
        peakBulkPayloads: 1,
        peakProtectedPayloads: 1,
        peakWaitingPayloads: 3,
        targetChanges: 0,
      },
      ...(group.client === "rust-native" ? { planning } : {}),
    });
    expect(renderReport(run)).toContain("Local work medians");
    const base = structuredClone(run);
    base.scenarios[0].samples[0].metrics!.scanMs = 45;
    const comparison = renderReport({ schemaVersion: 1, kind: "comparison", base, candidate: run });
    expect(comparison).toContain(`| ${group.scenario.id} | Base | 45.0 |`);
    expect(comparison).toContain(`| ${group.scenario.id} | Candidate | 20.0 |`);
    metrics.filesApplied = 0;
    expect(() => validateReport(run)).toThrow("Invalid");
    metrics.filesApplied = 1;
    metrics.noteAppliedP95Ms = 101;
    expect(() => validateReport(run)).toThrow("Invalid");
    metrics.noteAppliedP95Ms = 90;
    if (group.scenario.localWork === "disk") {
      local.cpuChanges = 1;
      expect(() => validateReport(run)).toThrow("Invalid");
      local.cpuChanges = 0;
    }
    if (group.client === "rust-native") {
      planning.discardedBytes = 101;
      expect(() => validateReport(run)).toThrow("Invalid");
      planning.discardedBytes = 0;
    }
    Object.assign(local, { path: "private" });
    expect(() => validateReport(run)).toThrow("Invalid");
  }
});

it("compares all initial sizes on both clients with shaped transfers only on Node/Wasm", () => {
  const { groups } = options(["--suite", "initial-all"], true);
  expect(groups).toHaveLength(18);
  for (const { scenario, client } of groups) {
    expect(options(["--client", client, "--scenario", scenario.id]).groups).toEqual([
      { scenario, client },
    ]);
  }
  const native = options(["--suite", "initial-all", "--client", "rust-native"]).groups;
  expect(native).toHaveLength(8);
  expect(native).toEqual(groups.filter((g) => g.client === "rust-native"));
  expect(() =>
    options([
      "--suite",
      "initial-all",
      "--client",
      "rust-native",
      "--scenario",
      "push-initial-priority",
    ]),
  ).toThrow();
});

it("measures initial transfers on both clients and requires completed foreground saves", () => {
  expect(
    options(["--suite", "initial-sync"]).groups.map((g) => [g.client, g.scenario.operation]),
  ).toEqual([
    ["node-wasm", "push"],
    ["node-wasm", "pull"],
    ["rust-native", "push"],
    ["rust-native", "pull"],
  ]);
  expect(() => options(["--suite", "initial-latency", "--client", "rust-native"])).toThrow();
  const data = report();
  const group = data.scenarios[0];
  group.scenario = selectScenarios("initial-latency")[0];
  const metrics = group.samples[0].metrics!;
  Object.assign(metrics, {
    filesApplied: 1,
    filesPerSec: 10,
    scanAndTransferMs: 120,
    peakChargedBytes: 1024,
  });
  expect(() => validateReport(data)).toThrow();
  Object.assign(metrics, {
    priorityEdits: 20,
    priorityEditP95Ms: 6,
    uploadRequests: 3,
    commitRequests: 2,
    transferItemsP50: 5,
    transferItemsP95: 9,
    commitItemsP95: 7,
  });
  expect(() => validateReport(data)).not.toThrow();
  expect(renderReport(data)).toContain(
    "| node-wasm | push-initial-priority | Run | 120.0 | 10.0 | — | 3.0 | 5.0 / 9.0 | 2.0 | 7.0 | 6.0 | 1.0 |",
  );
});

describe("paired samples and clock separation", () => {
  function batch(times: number[], warmup = 500) {
    const run = report();
    run.timings = { buildMs: 50, wallMs: 5000 };
    run.options = { ...run.options, iterations: times.length, warmup: 1 };
    const group = run.scenarios[0];
    const first = group.samples[0];
    group.samples = [warmup, ...times].map((totalMs, i) => ({
      ...first,
      rehearsal: i === 0,
      wallMs: totalMs + 20,
      preparationPhasesMs: i === 0 ? { seed: 5, restore: 1 } : { restore: 1 },
      metrics: { ...first.metrics!, totalMs },
    }));
    return run;
  }

  it("uses the median of paired changes and includes seed cost in the loop", () => {
    const base = batch([10, 100, 1000]);
    const candidate = batch([20, 50, 2000], 1);
    const comparison = {
      schemaVersion: 1,
      kind: "comparison",
      base,
      candidate,
      wallMs: 12345,
    } as const;
    const text = renderReport(comparison);
    expect(text).toContain("A/A comparison");
    expect(text).toContain("100.0% | 100.0% | 1 / 0 / 2 | 3/3");
    expect(text).toContain("Comparison total 12345.0 ms");
    expect(text).toContain("50.0 ms for builds");
    expect(text).toContain("| Base | 10.0 | 100.0 | 5.0 | 120.0 | 5.0 | — | 4.0 |");
    candidate.source.dirtyHash = "3".repeat(64);
    expect(renderReport(comparison)).not.toContain("A/A comparison");
    candidate.scenarios[0].samples.reverse();
    const partial = renderReport(comparison);
    expect(partial).toContain("failed/incomplete");
    expect(partial).not.toContain("%");
  });

  it("rejects invalid timing and snapshot fields in untrusted JSON", () => {
    for (const patch of [
      { timings: { wallMs: Infinity, buildMs: 3 } },
      { timings: { wallMs: 9, buildMs: -1 } },
      { options: { ...report().options, snapshots: 1 } },
    ])
      expect(() => validateReport({ ...report(), ...patch })).toThrow();
    const data = batch([10]);
    data.scenarios[0].samples[0].wallMs = -1;
    expect(() => validateReport(data)).toThrow();
  });

  it("requires the frozen workload ID, compatible backend and clean reopen counters", () => {
    const data = report();
    const group = data.scenarios[0];
    const definition = options([
      "--backend",
      "wasm",
      "--workload",
      "single-push",
      "--dataset",
      "notes-10",
    ]).groups[0];
    Object.assign(group, definition);
    group.samples[0].fixture = {
      ...group.samples[0].fixture!,
      files: 10,
      bytes: 40960,
      changedBytes: 4096,
    };
    Object.assign(group.samples[0].metrics!, {
      filesApplied: 1,
      uploadRequests: 1,
      firstNoteCommitAckMs: 15,
      noteAppliedP95Ms: 16,
    });
    validateReport(data);
    for (const patch of [
      { id: "forged" },
      { fixture: "large" },
      { plan: { ...group.scenario.plan, extra: "ignored" } },
      { plan: { ...group.scenario.plan, concurrency: 1 } },
      { plan: { ...group.scenario.plan, dataset: "constructor" } },
      { pageDelayMs: 88 },
      { operation: "pull" },
      { plan: null },
    ]) {
      const run = structuredClone(data);
      Object.assign(run.scenarios[0].scenario, patch);
      expect(() => validateReport(run)).toThrow("Invalid");
    }
    group.client = "simulation";
    expect(() => validateReport(data)).toThrow();
  });
});

it("keeps archived memory reports readable and rejects mismatched simulation remotes", () => {
  const simulation = (remote: string): Report => ({
    ...report(),
    runtime: "simulation",
    environment: { remote },
    options: { iterations: 1, warmup: 0, isolation: "fresh-process/simulation" },
    scenarios: options(["--backend", "simulation", "--remote", remote]).groups.map((g) => ({
      ...g,
      samples: [],
    })),
  });
  const api = simulation("api"),
    memory = simulation("memory");
  expect(renderReport(api)).toContain("Bun API engine");
  expect(renderReport(memory)).toContain("in-memory Rust remote");
  expect(() => assertComparable(memory, api)).toThrow("environment");
  for (const remote of ["unknown", "memory"]) {
    expect(() => validateReport({ ...api, environment: { remote } })).toThrow("Invalid");
  }
  const mixed = structuredClone(memory);
  mixed.scenarios[1] = api.scenarios[1];
  expect(() => validateReport(mixed)).toThrow("Invalid");
  const forged = structuredClone(memory);
  forged.scenarios[0].scenario.plan!.profileFingerprint = "a".repeat(64);
  expect(() => validateReport(forged)).toThrow("Invalid");
  delete forged.scenarios[0].scenario.plan!.profileFingerprint;
  expect(() => validateReport(forged)).toThrow("Invalid");
  const mobile = {
    ...memory,
    scenarios: options(["--env", "mobile"]).groups.map((g) => ({ ...g, samples: [] })),
  };
  expect(() => assertComparable(memory, mobile)).toThrow("scenarios");
  delete memory.environment.remote;
  expect(() => validateReport(memory)).toThrow("Invalid");
  for (const group of memory.scenarios) {
    delete group.scenario.plan!.remote;
    delete group.scenario.plan!.profile;
    delete group.scenario.plan!.profileFingerprint;
  }
  expect(renderReport(memory)).toContain("in-memory Rust remote");
});
