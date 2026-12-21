import { initialSync, initialLatency, isSchedulingScenario, localScenarios, schedulingScenarios, isMemoryScenario, reconcileIds, tuningScenarios, smokeIds, type Client, type Scenario, type Runtime } from "./profiles.ts";
import type { SyncMetrics } from "./metrics";
// Schema v1 archives can include the former comparison labels. Normalize
// only for lookup so old reports remain readable without adding runnable modes.
function workloadId(id: string) {
  return id.replace(/-fixed$/, "-adaptive");
}

const reconcileFields = [
  "filesScanned", "filesQueuedForUpsert", "filesQueuedForDelete", "filesPerSec", "effectiveMiBPerSec",
  "storeTransactions", "storeRowsWritten", "listMs", "readCalls", "readBytes", "statCalls", "storeWriteMs", "sampledRssIncreaseBytes", "maxEventLoopDelayMs",
] as const;
// Earlier comparison checkouts lack the Rust phase timers.
const phaseFields = ["loadEntriesMs", "selectionMs", "hashingMs", "prepareChangesMs", "commitMs"] as const;
const hashTimings = ["preStatSumMs", "readSumMs", "digestSumMs", "postStatSumMs"] as const;
type ReconcileFields = typeof hashTimings[number] | typeof reconcileFields[number] | typeof phaseFields[number];
type Metrics = Partial<Record<ReconcileFields, number>> & Pick<ReturnType<SyncMetrics["snapshot"]>, "totalMs" | "filesApplied"> & Partial<ReturnType<SyncMetrics["snapshot"]>> & { pageRequests?: number; downloadRequests?: number; downloadedBytes?: number; scanMs?: number; scanAndTransferMs?: number; scanPeakRssBytes?: number; scanPeakArrayBuffersBytes?: number };
const preparationPhases = ["server", "accountAndVault", "fixture", "seed", "clientConnect", "clientQueue", "incrementalSetup"] as const;
export type PreparationTimings = Partial<Record<typeof preparationPhases[number], number>>;
export type Sample = {
  rehearsal: boolean; status: "passed" | "failed"; preparationMs: number; verificationMs: number;
  preparationPhasesMs?: PreparationTimings;
  metrics: Metrics | null; error: string | null;
  fixture: { fingerprint: string; files: number; bytes: number; changedBytes: number } | null;
  policy: { storageLimitBytes: number } | null;
};
export type Report = {
  schemaVersion: 1; kind: "run"; runtime: Runtime; definition: string;
  source: { commit: string; dirtyHash: string | null; lockfile: string; cargoLockfile?: string; server?: "bun" | "node" };
  environment: Record<string, string | number>;
  options: { iterations: number; warmup: number; isolation: "fresh-process/prepared-session" | "fresh-process/local-store" };
  scenarios: { client?: Client; scenario: Scenario; samples: Sample[] }[];
};
export type Comparison = { schemaVersion: 1; kind: "comparison"; base: Report; candidate: Report };

export function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
export function assertComparable(base: Report, candidate: Report) {
  for (const field of ["runtime", "definition", "options", "environment"] as const) {
    if (JSON.stringify(base[field]) !== JSON.stringify(candidate[field])) throw new Error(`Incompatible comparison: ${field}`);
  }
  const definitions = (report: Report) => report.scenarios.map(g => [g.client ?? "node-wasm", g.scenario]);
  if (JSON.stringify(definitions(base)) !== JSON.stringify(definitions(candidate))) throw new Error("Incompatible comparison: scenarios");
  for (let i = 0; i < base.scenarios.length; i++) {
    const fingerprints = [...base.scenarios[i].samples, ...candidate.scenarios[i].samples].filter(s => s.status === "passed").map(s => JSON.stringify({ fixture: s.fixture, policy: s.policy }));
    if (new Set(fingerprints).size > 1) throw new Error("Incompatible comparison: fixture/policy");
  }
}

/** Validate untrusted CI artifacts before rendering. No source-controlled text becomes Markdown. */
export function validateReport(input: unknown): asserts input is Report | Comparison {
  const fail = (): never => { throw new Error("Invalid sync benchmark report"); };
  const record = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fail();
    return value as Record<string, unknown>;
  };
  const array = (value: unknown): unknown[] => Array.isArray(value) ? value : fail();
  const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const count = (n: unknown) => nonnegative(n) && Number.isSafeInteger(n);
  const fields = (value: unknown, names: string[]) => {
    const object = record(value);
    if (Object.keys(object).length !== names.length || !names.every(name => Object.hasOwn(object, name))) fail();
    return object;
  };
  const fingerprint = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  const oneOf = (value: unknown, choices: string[]) => typeof value === "string" && choices.includes(value);
  const value = record(input);
  if (value.schemaVersion !== 1) fail();
  if (value.kind === "comparison") {
    const base = value.base, candidate = value.candidate;
    validateReport(base); validateReport(candidate);
    if (base.kind !== "run" || candidate.kind !== "run") return fail();
    assertComparable(base, candidate);
    return;
  }
  if (value.kind !== "run" || !oneOf(value.runtime, ["self-host", "node", "cloudflare"]) || !fingerprint(value.definition)) fail();
  const source = record(value.source), options = record(value.options), environment = record(value.environment);
  if (source.server !== undefined && !oneOf(source.server, ["bun", "node"])) fail();
  if (typeof source.commit !== "string" || !/^[a-f0-9]{40,64}$/.test(source.commit)
    || !nonnegative(options.iterations) || !Number.isInteger(options.iterations) || options.iterations < 1 || options.iterations > 100
    || !nonnegative(options.warmup) || !Number.isInteger(options.warmup) || options.warmup > 10) fail();
  if (!fingerprint(source.lockfile) || (source.cargoLockfile !== undefined && !fingerprint(source.cargoLockfile)) || !(source.dirtyHash === null || fingerprint(source.dirtyHash))
    || !oneOf(options.isolation, ["fresh-process/prepared-session", "fresh-process/local-store"])
    || Object.values(environment).some(v => !(typeof v === "string" && v.length <= 2000) && !nonnegative(v))) fail();
  const groups = array(value.scenarios);
  if (groups.length > 30) fail();
  const ids = new Set<string>();
  for (const rawGroup of groups) {
    const group = record(rawGroup), scenario = record(group.scenario), samples = array(group.samples);
    if (typeof scenario.id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(scenario.id)) return fail();
    const client = group.client === undefined ? "node-wasm" : group.client;
    if (client !== "node-wasm" && client !== "rust-native") return fail();
    const key = `${client}/${scenario.id}`;
    if (ids.has(key) || samples.length > 110) fail();
    ids.add(key);
    if (scenario.bandwidth !== undefined) {
      const bandwidth = array(scenario.bandwidth);
      if (!bandwidth.length || bandwidth.length > 20) fail();
      let previous = -1;
      for (const [i, rawStep] of bandwidth.entries()) {
        const step = record(rawStep);
        if (!nonnegative(step.afterMs) || !nonnegative(step.bytesPerSecond) || step.bytesPerSecond === 0
          || (i === 0 ? step.afterMs !== 0 : step.afterMs <= previous)) return fail();
        previous = step.afterMs;
      }
    }
    const reconcile = scenario.operation === "reconcile";
    const delays = ["pageDelayMs", "downloadDelayMs", "uploadDelayMs", "commitDelayMs", "attachmentDelayMs"];
    if (scenario.version !== 1 || reconcile !== (options.isolation === "fresh-process/local-store")) fail();
    const id = workloadId(scenario.id);
    const scheduled = schedulingScenarios.find(s => s.id === id);
    const local = localScenarios.find(s => s.id === id);
    const archivedFixed = id !== scenario.id;
    if (scenario.scheduler !== undefined || archivedFixed) {
      if ((!local && !scheduled) || scenario.scheduler !== (archivedFixed ? "fixed" : "adaptive")) fail();
    }
    if (scenario.localWork !== local?.localWork) fail();
    if (local) {
      if (client !== (local.localWork === "read-ahead" ? "rust-native" : "node-wasm")
        || scenario.fixture !== local.fixture
        || scenario.operation !== local.operation || delays.some(k => scenario[k] !== record(local)[k])
        || scenario.bandwidth !== undefined) fail();
    } else if (scheduled) {
      if (client !== "node-wasm"
        || scenario.fixture !== scheduled.fixture || scenario.operation !== scheduled.operation) fail();
    }
    const tuning = tuningScenarios.find(s => s.id === scenario.id);
    if (tuning) {
      const widths = record(scenario.widths);
      if (!reconcile || scenario.fixture !== tuning.fixture ||
        widths.hash !== tuning.widths?.hash || widths.metadata !== tuning.widths?.metadata) fail();
    } else if (scenario.widths !== undefined) fail();
    const initial = [...initialSync, ...initialLatency].find(s => s.id === scenario.id);
    if (scenario.priorityEdits !== initial?.priorityEdits) fail();
    if (initial) {
      if ((initialLatency.includes(initial) && client !== "node-wasm")
        || scenario.fixture !== initial.fixture || scenario.operation !== initial.operation
        || scenario.bandwidth !== undefined || delays.some(k => scenario[k] !== record(initial)[k])) fail();
    } else if (reconcile) {
      if (value.runtime === "cloudflare" || group.client !== "node-wasm"
        || (!tuning && (!reconcileIds.some(id => scenario.id === id) || scenario.fixture !== scenario.id))
        || scenario.bandwidth !== undefined || delays.some(k => scenario[k] !== 0)) fail();
    } else if (!oneOf(scenario.fixture, ["bulk", "notes", "mixed", "large", "large-batch"])
      || !oneOf(scenario.operation, ["pull", "push", "incremental"])
      || delays.some(k => !nonnegative(scenario[k]))) fail();
    for (const rawSample of samples) {
      const sample = record(rawSample);
      if (!oneOf(sample.status, ["passed", "failed"]) || typeof sample.rehearsal !== "boolean") fail();
      if (!(sample.error === null || typeof sample.error === "string" && sample.error.length <= 4000)) fail();
      if (sample.preparationPhasesMs !== undefined) {
        const phases = record(sample.preparationPhasesMs);
        if (Object.entries(phases).some(([key, duration]) =>
          !preparationPhases.some(phase => phase === key) || !nonnegative(duration))) fail();
      }
      if (sample.fixture !== null) {
        const fixture = record(sample.fixture);
        if (!fingerprint(fixture.fingerprint) || ![fixture.files, fixture.bytes, fixture.changedBytes].every(nonnegative)) fail();
      }
      if (sample.policy !== null) {
        const policy = record(sample.policy);
        if (!nonnegative(policy.storageLimitBytes)) fail();
      }
      if (reconcile && sample.policy !== null) fail();
      if (sample.status === "passed" && (!sample.metrics || !sample.fixture || (!reconcile && !sample.policy))) fail();
      const metrics = sample.metrics == null ? {} : record(sample.metrics);
      for (const n of [sample.preparationMs, sample.verificationMs]) {
        if (n !== null && !nonnegative(n)) fail();
      }
      for (const [key, metric] of Object.entries(metrics)) {
        if (key === "local") {
          const stats = fields(metric, ["scanFiles", "scanBytes", "scanReadMs", "scanDigestMs", "cpuChanges", "diskChanges"]);
          if (![stats.scanFiles, stats.scanBytes, stats.cpuChanges, stats.diskChanges].every(count)
            || !nonnegative(stats.scanReadMs) || !nonnegative(stats.scanDigestMs)) fail();
        } else if (key === "planning") {
          const stats = fields(metric, ["calls", "bytes", "discardedBytes", "peakReadBytes", "windowChanges"]);
          if (!Object.values(stats).every(count) || Number(stats.discardedBytes) > Number(stats.bytes)) fail();
        } else if (key === "scheduling") {
          const peaks = fields(metric, [
            "peakCpuJobs", "peakDiskReads", "peakHttpRequests", "peakBulkHttpRequests",
            "peakBulkPayloads", "peakProtectedPayloads", "peakWaitingPayloads", "targetChanges",
          ]);
          if (!Object.values(peaks).every(count)) fail();
        } else if (key === "stageTimings") {
          const timings = fields(metric, ["cpu", "disk", "readAndHash", "http"]);
          for (const timing of Object.values(timings)) {
            const { calls, waitMs, serviceMs } = fields(timing, ["calls", "waitMs", "serviceMs"]);
            if (!count(calls) || !nonnegative(waitMs) || !nonnegative(serviceMs)) fail();
          }
        } else if (metric !== null && !nonnegative(metric)) fail();
      }
      if (sample.status === "passed" && (!nonnegative(metrics.totalMs) || metrics.totalMs <= 0)) fail();
      if (sample.status === "passed" && initial) {
        if (metrics.filesApplied !== record(sample.fixture).files || !nonnegative(metrics.scanAndTransferMs)
          || !nonnegative(metrics.filesPerSec) || !nonnegative(metrics.peakChargedBytes)) fail();
        if (initial.priorityEdits && (metrics.priorityEdits !== initial.priorityEdits || !nonnegative(metrics.priorityEditP95Ms))) fail();
      }
      if (sample.status === "passed" && local) {
        const stats = record(metrics.local), fixture = record(sample.fixture), scheduling = record(metrics.scheduling);
        const mode = local.localWork;
        if (!nonnegative(metrics.noteAppliedP95Ms) || metrics.noteAppliedP95Ms > Number(metrics.totalMs)
          || !nonnegative(metrics.scanMs) || !nonnegative(metrics.peakChargedBytes) || !scheduling.peakHttpRequests
          || metrics.filesApplied !== fixture.files || stats.scanFiles !== fixture.files || stats.scanBytes !== fixture.bytes
          || (archivedFixed && scheduling.targetChanges !== 0)
          || ((archivedFixed || mode === "disk" || mode === "read-ahead") && stats.cpuChanges !== 0)
          || ((archivedFixed || mode === "cpu" || mode === "read-ahead") && stats.diskChanges !== 0)) fail();
        if (mode === "read-ahead") {
          const plan = record(metrics.planning);
          if (!plan.calls || (archivedFixed && plan.windowChanges !== 0)
            || Number(plan.bytes) - Number(plan.discardedBytes) !== fixture.bytes) fail();
        } else if (!nonnegative(metrics.maxEventLoopDelayMs) || metrics.planning !== undefined) fail();
      }
      if (sample.status === "passed" && scheduled) {
        if (!nonnegative(metrics.noteAppliedP95Ms) || !nonnegative(metrics.effectiveMiBPerSec)
          || !nonnegative(metrics.peakChargedBytes) || !nonnegative(metrics.peakSampledRssBytes)
          || !record(metrics.scheduling).peakHttpRequests
          || (archivedFixed && record(metrics.scheduling).targetChanges !== 0)) fail();
      }
      if (sample.status === "passed" && reconcile) {
        const fixture = record(sample.fixture);
        const reopen = scenario.id === "reopen-unchanged-10k";
        if (reconcileFields.some(k => !nonnegative(metrics[k]))
          || phaseFields.some(k => metrics[k] !== undefined && !nonnegative(metrics[k]))
          || (hashTimings.some(k => metrics[k] !== undefined) && !hashTimings.every(k => nonnegative(metrics[k])))
          || !Number.isSafeInteger(fixture.files) || !fixture.files || metrics.filesApplied !== 0
          || metrics.filesScanned !== fixture.files || metrics.filesQueuedForDelete !== 0
          || metrics.filesQueuedForUpsert !== (reopen ? 0 : fixture.files)
          || fixture.changedBytes !== (reopen ? 0 : fixture.bytes)) fail();
      }
      if (sample.status === "passed" && group.client !== undefined && smokeIds.includes(scenario.id)) {
        const first = metrics[scenario.operation === "push" ? "firstNoteCommitAckMs" : "firstNoteAppliedMs"];
        if (!nonnegative(first) || !nonnegative(metrics.totalMs) || first > metrics.totalMs
          || metrics.filesApplied !== record(sample.fixture).files) fail();
      }
    }
  }
}
export function successful(report: Report): boolean {
  return report.scenarios.length > 0 && report.scenarios.every(g => g.samples.length === report.options.iterations + report.options.warmup && g.samples.every(s => s.status === "passed") && g.samples.filter(s => !s.rehearsal).length === report.options.iterations);
}
function otherMs(metrics: Metrics) {
  if (metrics.listMs === undefined) return;
  let tracked = metrics.listMs;
  for (const key of phaseFields) {
    const duration = metrics[key];
    if (duration === undefined) return;
    tracked += duration;
  }
  return Math.max(0, metrics.totalMs - tracked);
}

function renderReconcile(reports: Report[]) {
  let text = "\n### Median reconcile durations (ms)\n\n";
  text += "| Scenario | Run | List | Load entries | Selection | Hashing | Prepare changes | Commit | Other | Store transactions |\n";
  text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  let hashing = "\n| Scenario | Run | Pre-read stat | Read | Digest | Post-read stat |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
  let resources = "\n| Scenario | Run | Files/s | Read MiB/s | Reads | Stats | Transactions | Rows written | RSS increase (MiB) | Max event loop delay (ms) |\n";
  resources += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const measured = samples.filter(s => !s.rehearsal && s.status === "passed");
      const format = (key: ReconcileFields | "otherMs", divisor = 1) => {
        const values = measured.map(s => key === "otherMs" ? otherMs(s.metrics!) : s.metrics![key]).filter((n): n is number => typeof n === "number");
        const value = values.length === measured.length ? median(values) : null;
        return value === null ? "—" : (value / divisor).toFixed(1);
      };
      const row = `| ${scenario.id} | ${label} |`;
      hashing += `${row} ${hashTimings.map(k => format(k)).join(" | ")} |\n`;
      const phases = phaseFields.map(k => format(k)).join(" | ");
      text += `${row} ${format("listMs")} | ${phases} | ${format("otherMs")} | ${format("storeWriteMs")} |\n`;
      const values = [
        format("filesPerSec"), format("effectiveMiBPerSec"), format("readCalls"), format("statCalls"),
        format("storeTransactions"), format("storeRowsWritten"), format("sampledRssIncreaseBytes", 1024 ** 2),
        format("maxEventLoopDelayMs"),
      ];
      resources += `${row} ${values.join(" | ")} |\n`;
    }
  }
  text += "\nOther covers time outside listing and the five Rust phases, including file metadata transfer and filtering. It is calculated per sample before taking the median.\n";
  text += "\nStore transactions include reads and can overlap the commit phase. Missing phase measurements appear as —.\n";
  return text + "\nMedian sums of per-file latencies (ms). Concurrent operations overlap, so these sums can exceed elapsed hashing time.\n" + hashing + resources;
}

function renderInitialTransfers(reports: Report[]) {
  const ids = new Set([...initialSync, ...initialLatency].map(s => s.id));
  if (!reports[0].scenarios.some(group => ids.has(group.scenario.id))) return "";
  let text = "\n### Initial sync medians\n\n";
  text += "| Client | Scenario | Run | Scan + transfer (ms) | Files/s | HTTP stages | Body requests | Items p50 / p95 | Commits | Items p95 | Save p95 (ms) | Peak charged (KiB) | RSS (MiB) |\n";
  text += "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { client, scenario, samples } of report.scenarios) {
      if (!ids.has(scenario.id)) continue;
      const measured = samples.filter(s => !s.rehearsal && s.status === "passed").map(s => s.metrics!);
      const format = (read: (metrics: Metrics) => number | undefined | null, divisor = 1) => {
        const values = measured.map(read).filter((n): n is number => typeof n === "number");
        return median(values.map(n => n / divisor))?.toFixed(1) ?? "—";
      };
      const push = scenario.operation === "push";
      const fields = [
        client ?? "node-wasm", scenario.id, label, format(m => m.scanAndTransferMs), format(m => m.filesPerSec),
        format(m => m.stageTimings?.http.calls), format(m => push ? m.uploadRequests : m.downloadRequests),
        format(m => m.transferItemsP50) + " / " + format(m => m.transferItemsP95),
        push ? format(m => m.commitRequests) : "—", push ? format(m => m.commitItemsP95) : "—",
        format(m => m.priorityEditP95Ms), format(m => m.peakChargedBytes, 1024), format(m => m.peakSampledRssBytes, 1024 ** 2),
      ];
      text += `| ${fields.join(" | ")} |\n`;
    }
  }
  return text + "\nHTTP stages include control traffic. Body and commit counts come from the Node/Wasm transport. Items per request include singles. Percentiles are calculated within each sample.\n";
}

export function renderReport(input: Report | Comparison): string {
  validateReport(input);
  const reports = input.kind === "comparison" ? [input.base, input.candidate] : [input];
  let text = `<!-- synch-sync-client-benchmark -->\n## Sync benchmark (${reports[0].runtime})\n\n`;
  if (input.kind === "comparison" && input.base.source.commit === input.candidate.source.commit
    && input.base.source.dirtyHash === input.candidate.source.dirtyHash) {
    text += "A/A comparison on identical source. Differences show run-to-run variation.\n\n";
  }
  const reconcile = reports[0].options.isolation === "fresh-process/local-store";
  text += reconcile
    ? "Offline reconcile on filesystem vaults using Node/Wasm and a fresh in-memory store per sample.\n\n"
    : "Filesystem vaults and prepared sessions. Node/Wasm uses an in-memory store. Rust native uses SQLite.\n\n";
  text += "| Client | Scenario | Base median | Candidate median | Candidate min–max | Change | Samples |\n| --- | --- | ---: | ---: | ---: | ---: | ---: |\n";
  const current = reports.at(-1)!;
  for (let i = 0; i < current.scenarios.length; i++) {
    const values = (r: Report) => r.scenarios[i].samples.filter(s => !s.rehearsal && s.status === "passed").map(s => s.metrics!.totalMs);
    const before = input.kind === "comparison" ? median(values(input.base)) : null;
    const timings = values(current);
    const after = median(timings);
    const range = timings.length ? `${Math.min(...timings).toFixed(1)}–${Math.max(...timings).toFixed(1)} ms` : "—";
    const complete = reports.every(r => successful({ ...r, scenarios: [r.scenarios[i]] }));
    const delta = complete && before && after ? `${((after / before - 1) * 100).toFixed(1)}%` : "—";
    text += `| ${current.scenarios[i].client ?? "node-wasm"} | ${current.scenarios[i].scenario.id} | ${before?.toFixed(1) ?? "—"} ms | ${after?.toFixed(1) ?? "—"} ms | ${range} | ${delta} | ${values(current).length}/${current.options.iterations}${complete ? "" : " (failed/incomplete)"} |\n`;
  }
  text += "\nNegative change means faster. Partial/failed runs are not valid performance comparisons. Raw JSON includes individual samples. Node/Wasm also reports process RSS and JavaScript memory.\n";
  if (reconcile) {
    text += renderReconcile(reports);
  } else {
    text += "\n| Client | Scenario | First note event | Base (ms) | Current (ms) | Base scan (ms) | Current scan (ms) |\n| --- | --- | --- | ---: | ---: | ---: | ---: |\n";
    for (const [i, group] of current.scenarios.entries()) {
      const push = group.scenario.operation === "push";
      const event = push ? "Commit acknowledgement" : "Applied locally";
      const duration = (r: Report, key: keyof Metrics) => median(r.scenarios[i].samples.flatMap(s => {
        const ms = s.metrics?.[key];
        return !s.rehearsal && s.status === "passed" && typeof ms === "number" ? [ms] : [];
      }))?.toFixed(1) ?? "—";
      const note = push ? "firstNoteCommitAckMs" : "firstNoteAppliedMs";
      const base = input.kind === "comparison" ? input.base : undefined;
      text += `| ${group.client ?? "node-wasm"} | ${group.scenario.id} | ${event} | ${base ? duration(base, note) : "—"} | ${duration(current, note)} | ${push && base ? duration(base, "scanMs") : "—"} | ${push ? duration(current, "scanMs") : "—"} |\n`;
    }
  }
  text += renderInitialTransfers(reports);
  if (current.scenarios.some(group => group.scenario.localWork)) {
    text += "\n### Local work medians\n\n";
    text += "| Scenario | Run | Scan (ms) | Max loop delay (ms) | Note p95 (ms) | Peak charged (MiB) | CPU changes | Disk changes | Plan reads | Discarded bytes | Window changes |\n";
    text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!scenario.localWork) continue;
        const measured = samples.filter(s => !s.rehearsal && s.status === "passed").map(s => s.metrics!);
        const format = (read: (m: Metrics) => number | undefined) =>
          median(measured.map(read).filter((n): n is number => n !== undefined))?.toFixed(1) ?? "—";
        const values = [
          format(m => m.scanMs), format(m => m.maxEventLoopDelayMs), format(m => m.noteAppliedP95Ms!),
          format(m => m.peakChargedBytes! / 1024 ** 2), format(m => m.local?.cpuChanges), format(m => m.local?.diskChanges),
          format(m => m.planning?.calls), format(m => m.planning?.discardedBytes), format(m => m.planning?.windowChanges),
        ];
        text += `| ${scenario.id} | ${label} | ${values.join(" | ")} |\n`;
      }
    }
  }
  if (current.scenarios.some(group => isSchedulingScenario(workloadId(group.scenario.id)))) {
    text += "\n### Scheduling medians\n\n";
    text += "| Scenario | Run | MiB/s | Note completion p95 (ms) | Peak charged (MiB) | Peak RSS (MiB) | Peak HTTP | Target changes |\n";
    text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!isSchedulingScenario(workloadId(scenario.id))) continue;
        const measured = samples.filter(s => !s.rehearsal && s.status === "passed").map(s => s.metrics!);
        const format = (read: (m: Metrics) => number) => median(measured.map(read))?.toFixed(1) ?? "—";
        const values = [
          format(m => m.effectiveMiBPerSec!), format(m => m.noteAppliedP95Ms!),
          format(m => m.peakChargedBytes! / 1024 ** 2), format(m => m.peakSampledRssBytes! / 1024 ** 2),
          format(m => m.scheduling!.peakHttpRequests), format(m => m.scheduling!.targetChanges),
        ];
        text += `| ${scenario.id} | ${label} | ${values.join(" | ")} |\n`;
      }
    }
  }
  if (current.scenarios.some(group => isMemoryScenario(group.scenario))) {
    text += "\n### Median sampled client peaks (MiB)\n\n";
    text += "| Scenario | Run | Scan RSS | Scan buffers | Transfer RSS | Transfer buffers |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!isMemoryScenario(scenario)) continue;
        const measured = samples.filter(s => !s.rehearsal && s.status === "passed");
        const mib = (key: keyof Metrics) => {
          const value = median(measured.flatMap(s => {
            const bytes = s.metrics?.[key];
            return typeof bytes === "number" ? [bytes] : [];
          }));
          return value === null ? "—" : (value / 1024 ** 2).toFixed(1);
        };
        const scan = scenario.operation === "push" ? [mib("scanPeakRssBytes"), mib("scanPeakArrayBuffersBytes")] : ["—", "—"];
        text += `| ${scenario.id} | ${label} | ${scan.join(" | ")} | ${mib("peakSampledRssBytes")} | ${mib("peakArrayBuffersBytes")} |\n`;
      }
    }
    text += "\nRSS includes the entire client process. Buffers are ArrayBuffer allocations. Peaks can occur at different times.\n";
  }
  for (const [i, report] of reports.entries()) text += `\n${reports.length === 2 ? (i ? "Candidate" : "Base") : "Source"}: ${report.source.commit}${report.source.server ? " (" + report.source.server + ")" : ""}${report.source.dirtyHash ? ` (working tree ${report.source.dirtyHash.slice(0, 12)})` : ""}\n`;
  return text;
}
