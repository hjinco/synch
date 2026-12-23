import {
  measured,
  median,
  paired,
  renderCosts,
  renderRecovery,
  renderResources,
  renderTraces,
  renderWork,
} from "./summary.ts";
import { isDeepStrictEqual } from "node:util";
import { changedFiles, datasetSize, plannedScenario, type Plan } from "../planning/plans.ts";
import {
  initialSync,
  initialLatency,
  isSchedulingScenario,
  localScenarios,
  schedulingScenarios,
  isMemoryScenario,
  reconcileIds,
  tuningScenarios,
  smokeIds,
  type Client,
  type Scenario,
  type Runtime,
} from "../planning/profiles.ts";
import type { SyncMetrics } from "../measurement/metrics";
// Schema v1 archives can include the former comparison labels. Normalize
// only for lookup so old reports remain readable without adding runnable modes.
function workloadId(id: string) {
  return id.replace(/-fixed$/, "-adaptive");
}

const reconcileFields = [
  "filesScanned",
  "filesQueuedForUpsert",
  "filesQueuedForDelete",
  "filesPerSec",
  "effectiveMiBPerSec",
  "storeTransactions",
  "storeRowsWritten",
  "listMs",
  "readCalls",
  "readBytes",
  "statCalls",
  "storeWriteMs",
  "sampledRssIncreaseBytes",
  "maxEventLoopDelayMs",
] as const;
// Earlier comparison checkouts lack the Rust phase timers.
const phaseFields = [
  "loadEntriesMs",
  "selectionMs",
  "hashingMs",
  "prepareChangesMs",
  "commitMs",
] as const;
const hashTimings = ["preStatSumMs", "readSumMs", "digestSumMs", "postStatSumMs"] as const;
type ReconcileFields =
  | (typeof hashTimings)[number]
  | (typeof reconcileFields)[number]
  | (typeof phaseFields)[number];
const workFields = [
  "writeCalls",
  "writtenBytes",
  "storeReads",
  "storeRowsRead",
  "httpRequests",
  "listPages",
  "budgetBytes",
] as const;
const recoveryCounts = [
  "faultFired",
  "retryCount",
  "filesBeforeRecovery",
  "commitAttempts",
  "acceptedRevisions",
  "wireUploadBytes",
  "wireDownloadBytes",
  "referenceUploadBytes",
  "referenceDownloadBytes",
  "duplicateUploadBytes",
  "duplicateDownloadBytes",
  "duplicateBytes",
] as const;
const recoveryFields = [
  ...recoveryCounts,
  "faultAtMs",
  "convergenceMs",
  "firstRecoveredFileMs",
] as const;
export type Metrics = Partial<
  Record<
    | (typeof workFields)[number]
    | "virtualMs"
    | "interruptedAt"
    | "completionEvents"
    | "apiIpcMs"
    | "peakServerRequests"
    | "serverQueueMs"
    | "serverRequests"
    | "serverProcessingMs"
    | "serverStorageMs"
    | (typeof recoveryCounts)[number]
    | "faultAtMs"
    | "convergenceMs"
    | "modelAllocations"
    | "modelAllocationFailures"
    | "modelAllocatedBytes"
    | "modelReleasedBytes"
    | "peakModelBytes"
    | "foregroundAt"
    | "resumeToFirstFileMs"
    | "watchMs"
    | "idReadCalls",
    number
  >
> &
  Partial<Record<ReconcileFields, number>> &
  Pick<ReturnType<SyncMetrics["snapshot"]>, "totalMs" | "filesApplied"> &
  Partial<ReturnType<SyncMetrics["snapshot"]>> & {
    firstRecoveredFileMs?: number | null;
    pageRequests?: number;
    downloadRequests?: number;
    downloadedBytes?: number;
    scanMs?: number;
    scanAndTransferMs?: number;
    scanPeakRssBytes?: number;
    scanPeakArrayBuffersBytes?: number;
  };
const preparationPhases = [
  "server",
  "accountAndVault",
  "fixture",
  "seed",
  "clientConnect",
  "clientQueue",
  "incrementalSetup",
  "snapshot",
  "restore",
] as const;
export type PreparationTimings = Partial<Record<(typeof preparationPhases)[number], number>>;
export type Sample = {
  rehearsal: boolean;
  status: "passed" | "failed";
  preparationMs: number;
  verificationMs: number;
  preparationPhasesMs?: PreparationTimings;
  wallMs?: number;
  traceFile?: string;
  replayFile?: string;
  trace?: {
    queueMs: number;
    serviceMs: number;
    criticalMs: number;
    criticalOperations: number;
    cancelled: number;
    hostPollMs: number;
    apiIpcMs: number;
  };
  metrics: Metrics | null;
  error: string | null;
  fixture: { fingerprint: string; files: number; bytes: number; changedBytes: number } | null;
  policy: { storageLimitBytes: number } | null;
};
export type Report = {
  schemaVersion: 1;
  kind: "run";
  runtime: Runtime;
  definition: string;
  source: {
    commit: string;
    dirtyHash: string | null;
    lockfile: string;
    cargoLockfile?: string;
    server?: "bun" | "node";
  };
  environment: Record<string, string | number>;
  options: {
    iterations: number;
    warmup: number;
    snapshots?: boolean;
    trace?: true;
    isolation:
      | "fresh-process/simulation"
      | "fresh-process/prepared-session"
      | "fresh-process/local-store";
  };
  timings?: { buildMs: number; wallMs: number };
  scenarios: { client?: Client; scenario: Scenario; samples: Sample[] }[];
};
export type Comparison = {
  wallMs?: number;
  schemaVersion: 1;
  kind: "comparison";
  base: Report;
  candidate: Report;
};

export { median } from "./summary.ts";
export function assertComparable(base: Report, candidate: Report) {
  for (const field of ["runtime", "definition", "options", "environment"] as const) {
    if (JSON.stringify(base[field]) !== JSON.stringify(candidate[field]))
      throw new Error(`Incompatible comparison: ${field}`);
  }
  const definitions = (report: Report) =>
    report.scenarios.map((g) => [g.client ?? "node-wasm", g.scenario]);
  if (JSON.stringify(definitions(base)) !== JSON.stringify(definitions(candidate)))
    throw new Error("Incompatible comparison: scenarios");
  for (let i = 0; i < base.scenarios.length; i++) {
    const fingerprints = [...base.scenarios[i].samples, ...candidate.scenarios[i].samples]
      .filter((s) => s.status === "passed")
      .map((s) => JSON.stringify({ fixture: s.fixture, policy: s.policy }));
    if (new Set(fingerprints).size > 1) throw new Error("Incompatible comparison: fixture/policy");
  }
}

/** Validate untrusted CI artifacts before rendering. No source-controlled text becomes Markdown. */
export function validateReport(input: unknown): asserts input is Report | Comparison {
  const fail = (): never => {
    throw new Error("Invalid sync benchmark report");
  };
  const record = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fail();
    return value as Record<string, unknown>;
  };
  const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : fail());
  const nonnegative = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= 0;
  const count = (n: unknown) => nonnegative(n) && Number.isSafeInteger(n);
  const fields = (value: unknown, names: string[]) => {
    const object = record(value);
    if (
      Object.keys(object).length !== names.length ||
      !names.every((name) => Object.hasOwn(object, name))
    )
      fail();
    return object;
  };
  const fingerprint = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  const oneOf = (value: unknown, choices: string[]) =>
    typeof value === "string" && choices.includes(value);
  const value = record(input);
  if (value.schemaVersion !== 1 || (value.wallMs !== undefined && !nonnegative(value.wallMs)))
    fail();
  if (
    value.timings !== undefined &&
    !Object.values(fields(value.timings, ["buildMs", "wallMs"])).every(nonnegative)
  )
    fail();
  if (value.kind === "comparison") {
    const base = value.base,
      candidate = value.candidate;
    validateReport(base);
    validateReport(candidate);
    if (base.kind !== "run" || candidate.kind !== "run") return fail();
    assertComparable(base, candidate);
    return;
  }
  if (
    value.kind !== "run" ||
    !oneOf(value.runtime, ["self-host", "node", "cloudflare", "simulation"]) ||
    !fingerprint(value.definition)
  )
    fail();
  const source = record(value.source),
    options = record(value.options),
    environment = record(value.environment);
  if (options.snapshots !== undefined && typeof options.snapshots !== "boolean") fail();
  if (source.server !== undefined && !oneOf(source.server, ["bun", "node"])) fail();
  if (
    typeof source.commit !== "string" ||
    !/^[a-f0-9]{40,64}$/.test(source.commit) ||
    !nonnegative(options.iterations) ||
    !Number.isInteger(options.iterations) ||
    options.iterations < 1 ||
    options.iterations > 100 ||
    !nonnegative(options.warmup) ||
    !Number.isInteger(options.warmup) ||
    options.warmup > 10
  )
    fail();
  if (
    !fingerprint(source.lockfile) ||
    (source.cargoLockfile !== undefined && !fingerprint(source.cargoLockfile)) ||
    !(source.dirtyHash === null || fingerprint(source.dirtyHash)) ||
    !oneOf(options.isolation, [
      "fresh-process/prepared-session",
      "fresh-process/local-store",
      "fresh-process/simulation",
    ]) ||
    Object.values(environment).some(
      (v) => !(typeof v === "string" && v.length <= 2000) && !nonnegative(v),
    )
  )
    fail();
  const simulation = value.runtime === "simulation";
  if (options.trace !== undefined && (!simulation || options.trace !== true)) fail();
  if (
    simulation !== (options.isolation === "fresh-process/simulation") ||
    (simulation && options.snapshots)
  )
    fail();
  if (
    environment.remote !== undefined &&
    (!simulation || !oneOf(environment.remote, ["memory", "api"]))
  )
    fail();
  const groups = array(value.scenarios);
  if (groups.length > 30) fail();
  const ids = new Set<string>();
  for (const rawGroup of groups) {
    const group = record(rawGroup),
      scenario = record(group.scenario),
      samples = array(group.samples);
    if (typeof scenario.id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(scenario.id)) return fail();
    const client = group.client === undefined ? "node-wasm" : group.client;
    if (client !== "node-wasm" && client !== "rust-native" && client !== "simulation")
      return fail();
    if (simulation !== (client === "simulation")) fail();
    let planned: Scenario | undefined;
    if (scenario.plan !== undefined) {
      // Archived simulation reports predate remote selection and always used memory.
      const names = [
        "workload",
        "dataset",
        "network",
        "disk",
        "concurrency",
        "batchSize",
        "readers",
        "memoryMiB",
      ];
      if (environment.remote !== undefined) names.push("remote");
      if (simulation && Object.hasOwn(record(scenario.plan), "fault")) names.push("fault");
      if (simulation && Object.hasOwn(record(scenario.plan), "profile"))
        names.push("profile", "profileFingerprint");
      const plan = fields(scenario.plan, names);
      if (plan.remote !== environment.remote) fail();
      try {
        planned = plannedScenario(plan as Plan, client);
        if (!isDeepStrictEqual(planned, scenario)) fail();
      } catch {
        return fail();
      }
    } else if (simulation) fail();
    const key = `${client}/${scenario.id}`;
    if (ids.has(key) || samples.length > 110) fail();
    ids.add(key);
    if (scenario.bandwidth !== undefined) {
      const bandwidth = array(scenario.bandwidth);
      if (!bandwidth.length || bandwidth.length > 20) fail();
      let previous = -1;
      for (const [i, rawStep] of bandwidth.entries()) {
        const step = record(rawStep);
        if (
          !nonnegative(step.afterMs) ||
          !nonnegative(step.bytesPerSecond) ||
          step.bytesPerSecond === 0 ||
          (i === 0 ? step.afterMs !== 0 : step.afterMs <= previous)
        )
          return fail();
        previous = step.afterMs;
      }
    }
    const reconcile = !simulation && scenario.operation === "reconcile";
    const delays = [
      "pageDelayMs",
      "downloadDelayMs",
      "uploadDelayMs",
      "commitDelayMs",
      "attachmentDelayMs",
    ];
    if (
      scenario.version !== 1 ||
      (options.isolation === "fresh-process/local-store" && !reconcile) ||
      (!planned && reconcile && options.isolation !== "fresh-process/local-store")
    )
      fail();
    const id = workloadId(scenario.id);
    const scheduled = schedulingScenarios.find((s) => s.id === id);
    const local = localScenarios.find((s) => s.id === id);
    const archivedFixed = id !== scenario.id;
    if (scenario.scheduler !== undefined || archivedFixed) {
      if ((!local && !scheduled) || scenario.scheduler !== (archivedFixed ? "fixed" : "adaptive"))
        fail();
    }
    if (scenario.localWork !== local?.localWork) fail();
    if (local) {
      if (
        client !== (local.localWork === "read-ahead" ? "rust-native" : "node-wasm") ||
        scenario.fixture !== local.fixture ||
        scenario.operation !== local.operation ||
        delays.some((k) => scenario[k] !== record(local)[k]) ||
        scenario.bandwidth !== undefined
      )
        fail();
    } else if (scheduled) {
      if (
        client !== "node-wasm" ||
        scenario.fixture !== scheduled.fixture ||
        scenario.operation !== scheduled.operation
      )
        fail();
    }
    const tuning = tuningScenarios.find((s) => s.id === scenario.id);
    if (tuning) {
      const widths = record(scenario.widths);
      if (
        !reconcile ||
        scenario.fixture !== tuning.fixture ||
        widths.hash !== tuning.widths?.hash ||
        widths.metadata !== tuning.widths?.metadata
      )
        fail();
    } else if (scenario.widths !== undefined) fail();
    const initial = [...initialSync, ...initialLatency].find((s) => s.id === scenario.id);
    if (!planned && scenario.priorityEdits !== initial?.priorityEdits) fail();
    if (initial) {
      if (
        (initialLatency.includes(initial) && client !== "node-wasm") ||
        scenario.fixture !== initial.fixture ||
        scenario.operation !== initial.operation ||
        scenario.bandwidth !== undefined ||
        delays.some((k) => scenario[k] !== record(initial)[k])
      )
        fail();
    } else if (!planned && reconcile) {
      if (
        value.runtime === "cloudflare" ||
        group.client !== "node-wasm" ||
        (!tuning &&
          (!reconcileIds.some((id) => scenario.id === id) || scenario.fixture !== scenario.id)) ||
        scenario.bandwidth !== undefined ||
        delays.some((k) => scenario[k] !== 0)
      )
        fail();
    } else if (
      !planned &&
      (!oneOf(scenario.fixture, ["bulk", "notes", "mixed", "large", "large-batch"]) ||
        !oneOf(scenario.operation, ["pull", "push", "incremental"]) ||
        delays.some((k) => !nonnegative(scenario[k])))
    )
      fail();
    for (const rawSample of samples) {
      const sample = record(rawSample);
      if (!oneOf(sample.status, ["passed", "failed"]) || typeof sample.rehearsal !== "boolean")
        fail();
      if (!(
        sample.error === null ||
        (typeof sample.error === "string" && sample.error.length <= 4000)
      ))
        fail();
      if (
        sample.replayFile !== undefined &&
        (!planned?.plan?.fault ||
          typeof sample.replayFile !== "string" ||
          !/^(run|base|candidate)-(warmup-)?[a-zA-Z0-9-]{1,80}-[1-9][0-9]{0,2}\.json$/.test(
            sample.replayFile,
          ))
      )
        fail();
      const traced = options.trace && !sample.rehearsal && sample.status === "passed";
      if (
        traced
          ? typeof sample.traceFile !== "string" ||
            !/^(run|base|candidate)-[a-zA-Z0-9-]{1,80}-[1-9][0-9]{0,2}\.json$/.test(
              sample.traceFile,
            )
          : sample.traceFile !== undefined
      )
        fail();
      if (sample.wallMs !== undefined && !nonnegative(sample.wallMs)) fail();
      if (sample.preparationPhasesMs !== undefined) {
        const phases = record(sample.preparationPhasesMs);
        if (
          Object.entries(phases).some(
            ([key, duration]) =>
              !preparationPhases.some((phase) => phase === key) || !nonnegative(duration),
          )
        )
          fail();
      }
      if (sample.fixture !== null) {
        const fixture = record(sample.fixture);
        if (
          !fingerprint(fixture.fingerprint) ||
          ![fixture.files, fixture.bytes, fixture.changedBytes].every(nonnegative)
        )
          fail();
      }
      if (sample.policy !== null) {
        const policy = record(sample.policy);
        if (!nonnegative(policy.storageLimitBytes)) fail();
      }
      if ((reconcile || simulation) && sample.policy !== null) fail();
      if (
        sample.status === "passed" &&
        (!sample.metrics || !sample.fixture || (!simulation && !reconcile && !sample.policy))
      )
        fail();
      const metrics = sample.metrics == null ? {} : record(sample.metrics);
      if (!planned?.plan?.fault && recoveryFields.some((key) => metrics[key] !== undefined)) fail();
      if (traced) {
        const trace = fields(sample.trace, [
          "queueMs",
          "serviceMs",
          "criticalMs",
          "criticalOperations",
          "cancelled",
          "hostPollMs",
          "apiIpcMs",
        ]);
        if (
          !Object.values(trace).every(nonnegative) ||
          !count(trace.criticalOperations) ||
          !count(trace.cancelled) ||
          Number(trace.criticalMs) > Number(metrics.virtualMs) + 1e-6 ||
          Number(trace.criticalMs) > Number(trace.queueMs) + Number(trace.serviceMs) + 1e-6
        )
          fail();
      } else if (sample.trace !== undefined) fail();
      for (const n of [sample.preparationMs, sample.verificationMs]) {
        if (n !== null && !nonnegative(n)) fail();
      }
      for (const [key, metric] of Object.entries(metrics)) {
        if (key === "local") {
          const stats = fields(metric, [
            "scanFiles",
            "scanBytes",
            "scanReadMs",
            "scanDigestMs",
            "cpuChanges",
            "diskChanges",
          ]);
          if (
            ![stats.scanFiles, stats.scanBytes, stats.cpuChanges, stats.diskChanges].every(count) ||
            !nonnegative(stats.scanReadMs) ||
            !nonnegative(stats.scanDigestMs)
          )
            fail();
        } else if (key === "planning") {
          const stats = fields(metric, [
            "calls",
            "bytes",
            "discardedBytes",
            "peakReadBytes",
            "windowChanges",
          ]);
          if (
            !Object.values(stats).every(count) ||
            Number(stats.discardedBytes) > Number(stats.bytes)
          )
            fail();
        } else if (key === "scheduling") {
          const peaks = fields(metric, [
            "peakCpuJobs",
            "peakDiskReads",
            "peakHttpRequests",
            "peakBulkHttpRequests",
            "peakBulkPayloads",
            "peakProtectedPayloads",
            "peakWaitingPayloads",
            "targetChanges",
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
      if (sample.status === "passed" && (!nonnegative(metrics.totalMs) || metrics.totalMs <= 0))
        fail();
      if (sample.status === "passed") {
        const {
          firstUploadDispatchMs: first,
          lastUploadDispatchMs: last,
          uploadDispatchGapP95Ms: p95,
          uploadDispatchGapMaxMs: max,
        } = metrics;
        // Older and non-Wasm reports may omit the entire group.
        if ([first, last, p95, max].some((t) => t != null)) {
          if (
            !nonnegative(first) ||
            !nonnegative(last) ||
            last < first ||
            last > Number(metrics.totalMs) ||
            !count(metrics.uploadRequests) ||
            !metrics.uploadRequests
          )
            fail();
          if (metrics.uploadRequests === 1) {
            if (first !== last || p95 !== null || max !== null) fail();
          } else if (
            !nonnegative(p95) ||
            !nonnegative(max) ||
            p95 > max ||
            max > Number(last) - Number(first)
          )
            fail();
        }
      }
      if (sample.status === "passed" && planned) {
        const fixture = record(sample.fixture);
        const plan = planned.plan!;
        const { files, bytes } = datasetSize(plan);
        const changed = changedFiles(planned, files);
        if (
          fixture.files !== files ||
          fixture.bytes !== bytes ||
          fixture.changedBytes !== (changed === files ? bytes : changed * 4096) ||
          metrics.filesApplied !== (planned.operation === "reconcile" ? 0 : changed)
        )
          fail();
        if (planned.operation !== "reconcile" && plan.dataset !== "attachments") {
          const first =
            metrics[planned.operation === "push" ? "firstNoteCommitAckMs" : "firstNoteAppliedMs"];
          const end = Number(simulation ? metrics.virtualMs : metrics.totalMs);
          if (
            !nonnegative(first) ||
            first > end ||
            !nonnegative(metrics.noteAppliedP95Ms) ||
            metrics.noteAppliedP95Ms > end
          )
            fail();
        }
        if (
          plan.workload === "initial-edit" &&
          (!count(metrics.foregroundAt) ||
            Number(metrics.foregroundAt) < 1 ||
            Number(metrics.foregroundAt) >= files ||
            metrics.uploadRequests !== 1 ||
            metrics.commitRequests !== 1)
        )
          fail();
        if (plan.fault) {
          const { faultAtMs, convergenceMs, firstRecoveredFileMs } = metrics;
          if (
            recoveryCounts.some((key) => !count(metrics[key])) ||
            metrics.faultFired !== 1 ||
            !metrics.retryCount ||
            !nonnegative(faultAtMs) ||
            !nonnegative(convergenceMs) ||
            faultAtMs > Number(metrics.virtualMs) ||
            Math.abs(faultAtMs + convergenceMs - Number(metrics.virtualMs)) > 1e-6 ||
            Number(metrics.filesBeforeRecovery) > changed ||
            (metrics.filesBeforeRecovery === changed
              ? firstRecoveredFileMs !== null
              : !nonnegative(firstRecoveredFileMs) || firstRecoveredFileMs > convergenceMs) ||
            metrics.acceptedRevisions !== (planned.operation === "push" ? changed : 0) ||
            Number(metrics.commitAttempts) < Number(metrics.commitRequests) ||
            Number(metrics.wireUploadBytes) < Number(metrics.uploadedBytes) ||
            Number(metrics.wireDownloadBytes) < Number(metrics.downloadedBytes) ||
            metrics.duplicateUploadBytes !==
              Math.max(0, Number(metrics.wireUploadBytes) - Number(metrics.referenceUploadBytes)) ||
            metrics.duplicateDownloadBytes !==
              Math.max(
                0,
                Number(metrics.wireDownloadBytes) - Number(metrics.referenceDownloadBytes),
              ) ||
            metrics.duplicateBytes !==
              Number(metrics.duplicateUploadBytes) + Number(metrics.duplicateDownloadBytes)
          )
            fail();
        } else {
          if (plan.workload === "single-push" && metrics.uploadRequests !== 1) fail();
          if (plan.workload === "single-pull" && metrics.downloadRequests !== 1) fail();
        }
        if (
          plan.workload === "watch-create" &&
          (!nonnegative(metrics.watchMs) || metrics.watchMs > Number(metrics.totalMs))
        )
          fail();
        if (
          plan.workload === "resume" &&
          (!count(metrics.interruptedAt) ||
            Number(metrics.interruptedAt) < Math.floor(files / 3) ||
            Number(metrics.interruptedAt) >= files)
        )
          fail();
        if (
          metrics.idReadCalls !== undefined &&
          (!count(metrics.idReadCalls) || Number(metrics.idReadCalls) > Number(metrics.storeReads))
        )
          fail();
        if (
          metrics.resumeToFirstFileMs !== undefined &&
          (plan.workload !== "resume" ||
            !nonnegative(metrics.resumeToFirstFileMs) ||
            metrics.resumeToFirstFileMs > Number(simulation ? metrics.virtualMs : metrics.totalMs))
        )
          fail();
        if (simulation) {
          if (
            metrics.apiIpcMs !== undefined &&
            (environment.remote !== "api" ||
              !nonnegative(metrics.apiIpcMs) ||
              metrics.apiIpcMs > Number(metrics.totalMs))
          )
            fail();
          const server = plan.profile?.server;
          if (
            server &&
            (!count(metrics.serverRequests) ||
              !count(metrics.peakServerRequests) ||
              Number(metrics.peakServerRequests) > server.requestLimit ||
              Number(metrics.peakServerRequests) > Number(metrics.serverRequests) ||
              !nonnegative(metrics.serverQueueMs) ||
              !nonnegative(metrics.serverProcessingMs) ||
              !nonnegative(metrics.serverStorageMs))
          )
            fail();
          const memory = plan.profile?.memory;
          if (memory) {
            if (
              [
                "modelAllocations",
                "modelAllocationFailures",
                "modelAllocatedBytes",
                "modelReleasedBytes",
                "peakModelBytes",
              ].some((k) => !count(metrics[k])) ||
              metrics.modelAllocatedBytes !== metrics.modelReleasedBytes ||
              Number(metrics.peakModelBytes) > memory.capacityMiB * 1024 ** 2 ||
              Number(metrics.peakModelBytes) < memory.pressureMiB * 1024 ** 2 ||
              Number(metrics.modelAllocationFailures) > Number(metrics.modelAllocations)
            )
              fail();
          }
          if (
            !nonnegative(metrics.virtualMs) ||
            !nonnegative(metrics.peakChargedBytes) ||
            metrics.budgetBytes !== plan.memoryMiB * 1024 ** 2 ||
            Number(metrics.peakChargedBytes) >
              Number(metrics.budgetBytes) + Number(metrics.peakExclusiveOverageBytes ?? 0) ||
            [
              ...workFields,
              "statCalls",
              "readCalls",
              "readBytes",
              "storeTransactions",
              "storeRowsWritten",
              "downloadRequests",
              "uploadRequests",
              "downloadedBytes",
              "uploadedBytes",
              "commitRequests",
              "pageRequests",
            ].some((k) => !count(metrics[k]))
          )
            fail();
          for (const field of [
            "firstNoteAppliedMs",
            "firstNoteCommitAckMs",
            "noteAppliedP95Ms",
            "fileAppliedP95Ms",
            "priorityEditP95Ms",
          ]) {
            const t = metrics[field];
            if (t !== null && (!nonnegative(t) || t > Number(metrics.virtualMs))) fail();
          }
        }
        if (
          planned.priorityEdits &&
          (metrics.priorityEdits !== planned.priorityEdits ||
            !nonnegative(metrics.priorityEditP95Ms))
        )
          fail();
        if (plan.workload === "reopen" && (metrics.readCalls !== 0 || fixture.changedBytes !== 0))
          fail();
        if (plan.workload === "move" && metrics.uploadedBytes !== 0) fail();
      }
      if (sample.status === "passed" && initial) {
        if (
          metrics.filesApplied !== record(sample.fixture).files ||
          !nonnegative(metrics.scanAndTransferMs) ||
          !nonnegative(metrics.filesPerSec) ||
          !nonnegative(metrics.peakChargedBytes)
        )
          fail();
        if (
          initial.priorityEdits &&
          (metrics.priorityEdits !== initial.priorityEdits ||
            !nonnegative(metrics.priorityEditP95Ms))
        )
          fail();
      }
      if (sample.status === "passed" && local) {
        const stats = record(metrics.local),
          fixture = record(sample.fixture),
          scheduling = record(metrics.scheduling);
        const mode = local.localWork;
        if (
          !nonnegative(metrics.noteAppliedP95Ms) ||
          metrics.noteAppliedP95Ms > Number(metrics.totalMs) ||
          !nonnegative(metrics.scanMs) ||
          !nonnegative(metrics.peakChargedBytes) ||
          !scheduling.peakHttpRequests ||
          metrics.filesApplied !== fixture.files ||
          stats.scanFiles !== fixture.files ||
          stats.scanBytes !== fixture.bytes ||
          (archivedFixed && scheduling.targetChanges !== 0) ||
          ((archivedFixed || mode === "disk" || mode === "read-ahead") && stats.cpuChanges !== 0) ||
          ((archivedFixed || mode === "cpu" || mode === "read-ahead") && stats.diskChanges !== 0)
        )
          fail();
        if (mode === "read-ahead") {
          const plan = record(metrics.planning);
          if (
            !plan.calls ||
            (archivedFixed && plan.windowChanges !== 0) ||
            Number(plan.bytes) - Number(plan.discardedBytes) !== fixture.bytes
          )
            fail();
        } else if (!nonnegative(metrics.maxEventLoopDelayMs) || metrics.planning !== undefined)
          fail();
      }
      if (sample.status === "passed" && scheduled) {
        if (
          !nonnegative(metrics.noteAppliedP95Ms) ||
          !nonnegative(metrics.effectiveMiBPerSec) ||
          !nonnegative(metrics.peakChargedBytes) ||
          !nonnegative(metrics.peakSampledRssBytes) ||
          !record(metrics.scheduling).peakHttpRequests ||
          (archivedFixed && record(metrics.scheduling).targetChanges !== 0)
        )
          fail();
      }
      if (sample.status === "passed" && reconcile) {
        const fixture = record(sample.fixture);
        const reopen =
          scenario.id === "reopen-unchanged-10k" || planned?.plan?.workload === "reopen";
        if (
          reconcileFields.some((k) => !nonnegative(metrics[k])) ||
          phaseFields.some((k) => metrics[k] !== undefined && !nonnegative(metrics[k])) ||
          (hashTimings.some((k) => metrics[k] !== undefined) &&
            !hashTimings.every((k) => nonnegative(metrics[k]))) ||
          !Number.isSafeInteger(fixture.files) ||
          !fixture.files ||
          metrics.filesApplied !== 0 ||
          metrics.filesScanned !== fixture.files ||
          metrics.filesQueuedForDelete !== 0 ||
          metrics.filesQueuedForUpsert !== (reopen ? 0 : fixture.files) ||
          fixture.changedBytes !== (reopen ? 0 : fixture.bytes)
        )
          fail();
      }
      if (
        sample.status === "passed" &&
        group.client !== undefined &&
        smokeIds.includes(scenario.id)
      ) {
        const first =
          metrics[scenario.operation === "push" ? "firstNoteCommitAckMs" : "firstNoteAppliedMs"];
        if (
          !nonnegative(first) ||
          !nonnegative(metrics.totalMs) ||
          first > metrics.totalMs ||
          metrics.filesApplied !== record(sample.fixture).files
        )
          fail();
      }
    }
  }
}
export function successful(report: Report): boolean {
  return (
    report.scenarios.length > 0 &&
    report.scenarios.every(
      (g) =>
        g.samples.length === report.options.iterations + report.options.warmup &&
        g.samples.every(
          (s, i) => s.status === "passed" && s.rehearsal === i < report.options.warmup,
        ),
    )
  );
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
  text +=
    "| Scenario | Run | List | Load entries | Selection | Hashing | Prepare changes | Commit | Other | Store transactions |\n";
  text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  let hashing =
    "\n| Scenario | Run | Pre-read stat | Read | Digest | Post-read stat |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
  let resources =
    "\n| Scenario | Run | Files/s | Read MiB/s | Reads | Stats | Transactions | Rows written | RSS increase (MiB) | Max event loop delay (ms) |\n";
  resources += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const measured = samples.filter((s) => !s.rehearsal && s.status === "passed");
      const format = (key: ReconcileFields | "otherMs", divisor = 1) => {
        const values = measured
          .map((s) => (key === "otherMs" ? otherMs(s.metrics!) : s.metrics![key]))
          .filter((n): n is number => typeof n === "number");
        const value = values.length === measured.length ? median(values) : null;
        return value === null ? "—" : (value / divisor).toFixed(1);
      };
      const row = `| ${scenario.id} | ${label} |`;
      hashing += `${row} ${hashTimings.map((k) => format(k)).join(" | ")} |\n`;
      const phases = phaseFields.map((k) => format(k)).join(" | ");
      text += `${row} ${format("listMs")} | ${phases} | ${format("otherMs")} | ${format("storeWriteMs")} |\n`;
      const values = [
        format("filesPerSec"),
        format("effectiveMiBPerSec"),
        format("readCalls"),
        format("statCalls"),
        format("storeTransactions"),
        format("storeRowsWritten"),
        format("sampledRssIncreaseBytes", 1024 ** 2),
        format("maxEventLoopDelayMs"),
      ];
      resources += `${row} ${values.join(" | ")} |\n`;
    }
  }
  text +=
    "\nOther covers time outside listing and the five Rust phases, including file metadata transfer and filtering. It is calculated per sample before taking the median.\n";
  text +=
    "\nStore transactions include reads and can overlap the commit phase. Missing phase measurements appear as —.\n";
  return (
    text +
    "\nMedian sums of per-file latencies (ms). Concurrent operations overlap, so these sums can exceed elapsed hashing time.\n" +
    hashing +
    resources
  );
}

function renderInitialTransfers(reports: Report[]) {
  const ids = new Set([...initialSync, ...initialLatency].map((s) => s.id));
  if (!reports[0].scenarios.some((group) => ids.has(group.scenario.id))) return "";
  let text = "\n### Initial sync medians\n\n";
  text +=
    "| Client | Scenario | Run | Scan + transfer (ms) | Files/s | HTTP stages | Body requests | Items p50 / p95 | Commits | Items p95 | Save p95 (ms) | Peak charged (KiB) | RSS (MiB) |\n";
  text +=
    "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { client, scenario, samples } of report.scenarios) {
      if (!ids.has(scenario.id)) continue;
      const measured = samples
        .filter((s) => !s.rehearsal && s.status === "passed")
        .map((s) => s.metrics!);
      const format = (read: (metrics: Metrics) => number | undefined | null, divisor = 1) => {
        const values = measured.map(read).filter((n): n is number => typeof n === "number");
        return median(values.map((n) => n / divisor))?.toFixed(1) ?? "—";
      };
      const push = scenario.operation === "push";
      const fields = [
        client ?? "node-wasm",
        scenario.id,
        label,
        format((m) => m.scanAndTransferMs),
        format((m) => m.filesPerSec),
        format((m) => m.stageTimings?.http.calls),
        format((m) => (push ? m.uploadRequests : m.downloadRequests)),
        format((m) => m.transferItemsP50) + " / " + format((m) => m.transferItemsP95),
        push ? format((m) => m.commitRequests) : "—",
        push ? format((m) => m.commitItemsP95) : "—",
        format((m) => m.priorityEditP95Ms),
        format((m) => m.peakChargedBytes, 1024),
        format((m) => m.peakSampledRssBytes, 1024 ** 2),
      ];
      text += `| ${fields.join(" | ")} |\n`;
    }
  }
  return (
    text +
    "\nHTTP stages include control traffic. Body and commit counts come from the Node/Wasm transport. Items per request include singles. Percentiles are calculated within each sample.\n"
  );
}

export function renderReport(input: Report | Comparison): string {
  validateReport(input);
  const reports = input.kind === "comparison" ? [input.base, input.candidate] : [input];
  let text = `## Sync benchmark (${reports[0].runtime})\n\n`;
  if (
    input.kind === "comparison" &&
    input.base.source.commit === input.candidate.source.commit &&
    input.base.source.dirtyHash === input.candidate.source.dirtyHash
  ) {
    text += "A/A comparison on identical source. Differences show run-to-run variation.\n\n";
  }
  const reconcile = reports[0].options.isolation === "fresh-process/local-store";
  const simulation = reports[0].runtime === "simulation";
  const remote =
    reports[0].environment.remote === "api"
      ? `The Bun API engine uses ${reports[0].environment.apiSqlite === "memory" ? "in-memory" : "file-backed"} SQLite and in-memory ciphertext. API calls and IPC contribute to real time.`
      : "Each sample uses an isolated in-memory Rust remote.";
  text += simulation
    ? `Virtual time models shared disk and network I/O. CPU work runs on the host and appears in measured real time. ${remote}\n\n`
    : reconcile
      ? "Offline reconcile on filesystem vaults using Node/Wasm and a fresh in-memory store per sample.\n\n"
      : "Filesystem vaults and prepared sessions. Node/Wasm uses an in-memory store. Rust native uses SQLite.\n\n";
  const current = reports.at(-1)!;
  const comparing = input.kind === "comparison";
  text += comparing
    ? "| Client | Scenario | Clock | Base median | Candidate median | Paired change | Median absolute gap | Faster / tied / slower | Pairs |\n| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n"
    : "| Client | Scenario | Clock | Median | Min–max | Samples |\n| --- | --- | --- | ---: | ---: | ---: |\n";
  const duration = (ms: number | null) => (ms === null ? "—" : `${ms.toFixed(2)} ms`);
  for (const [i, group] of current.scenarios.entries()) {
    const complete = reports.every((r) => successful({ ...r, scenarios: [r.scenarios[i]] }));
    for (const clock of simulation ? (["virtualMs", "totalMs"] as const) : (["totalMs"] as const)) {
      const values = (r: Report) => measured(r.scenarios[i].samples).map((s) => s.metrics![clock]!);
      const timings = values(current);
      const before = comparing ? values(input.base) : [];
      const pairs = comparing && complete ? paired(before, timings) : null;
      const range = timings.length
        ? `${Math.min(...timings).toFixed(2)}–${duration(Math.max(...timings))}`
        : "—";
      const count = comparing ? Math.min(timings.length, before.length) : timings.length;
      const columns = comparing
        ? [
            duration(median(before)),
            duration(median(timings)),
            pairs ? `${pairs.delta.toFixed(1)}%` : "—",
            pairs ? `${pairs.absolute.toFixed(1)}%` : "—",
            pairs ? `${pairs.faster} / ${pairs.tied} / ${pairs.slower}` : "—",
          ]
        : [duration(median(timings)), range];
      text +=
        "| " +
        [
          group.client ?? "node-wasm",
          group.scenario.id,
          clock === "virtualMs" ? "Virtual" : "Real",
          ...columns,
          `${count}/${current.options.iterations}${complete ? "" : " (failed/incomplete)"}`,
        ].join(" | ") +
        " |\n";
    }
  }
  if (comparing)
    text +=
      "\nNegative change means faster. Each pair compares adjacent base and candidate samples. A/A absolute gaps estimate noise. Failed, incomplete or zero-baseline runs have no delta.\n";
  text +=
    renderCosts(input, reports) +
    renderWork(reports) +
    renderRecovery(reports) +
    renderResources(reports) +
    renderTraces(reports);
  if (reconcile) {
    text += renderReconcile(reports);
  } else if (!current.scenarios.some((g) => g.scenario.plan)) {
    text +=
      "\n| Client | Scenario | First note event | Base (ms) | Current (ms) | Base scan (ms) | Current scan (ms) |\n| --- | --- | --- | ---: | ---: | ---: | ---: |\n";
    for (const [i, group] of current.scenarios.entries()) {
      const push = group.scenario.operation === "push";
      const event = push ? "Commit acknowledgement" : "Applied locally";
      const duration = (r: Report, key: keyof Metrics) =>
        median(
          r.scenarios[i].samples.flatMap((s) => {
            const ms = s.metrics?.[key];
            return !s.rehearsal && s.status === "passed" && typeof ms === "number" ? [ms] : [];
          }),
        )?.toFixed(1) ?? "—";
      const note = push ? "firstNoteCommitAckMs" : "firstNoteAppliedMs";
      const base = input.kind === "comparison" ? input.base : undefined;
      text += `| ${group.client ?? "node-wasm"} | ${group.scenario.id} | ${event} | ${base ? duration(base, note) : "—"} | ${duration(current, note)} | ${push && base ? duration(base, "scanMs") : "—"} | ${push ? duration(current, "scanMs") : "—"} |\n`;
    }
  }
  text += renderInitialTransfers(reports);
  if (current.scenarios.some((group) => group.scenario.localWork)) {
    text += "\n### Local work medians\n\n";
    text +=
      "| Scenario | Run | Scan (ms) | Max loop delay (ms) | Note p95 (ms) | Peak charged (MiB) | CPU changes | Disk changes | Plan reads | Discarded bytes | Window changes |\n";
    text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!scenario.localWork) continue;
        const measured = samples
          .filter((s) => !s.rehearsal && s.status === "passed")
          .map((s) => s.metrics!);
        const format = (read: (m: Metrics) => number | undefined) =>
          median(measured.map(read).filter((n): n is number => n !== undefined))?.toFixed(1) ?? "—";
        const values = [
          format((m) => m.scanMs),
          format((m) => m.maxEventLoopDelayMs),
          format((m) => m.noteAppliedP95Ms!),
          format((m) => m.peakChargedBytes! / 1024 ** 2),
          format((m) => m.local?.cpuChanges),
          format((m) => m.local?.diskChanges),
          format((m) => m.planning?.calls),
          format((m) => m.planning?.discardedBytes),
          format((m) => m.planning?.windowChanges),
        ];
        text += `| ${scenario.id} | ${label} | ${values.join(" | ")} |\n`;
      }
    }
  }
  if (current.scenarios.some((group) => isSchedulingScenario(workloadId(group.scenario.id)))) {
    text += "\n### Scheduling medians\n\n";
    text +=
      "| Scenario | Run | MiB/s | Note completion p95 (ms) | Peak charged (MiB) | Peak RSS (MiB) | Peak HTTP | Target changes |\n";
    text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!isSchedulingScenario(workloadId(scenario.id))) continue;
        const measured = samples
          .filter((s) => !s.rehearsal && s.status === "passed")
          .map((s) => s.metrics!);
        const format = (read: (m: Metrics) => number) =>
          median(measured.map(read))?.toFixed(1) ?? "—";
        const values = [
          format((m) => m.effectiveMiBPerSec!),
          format((m) => m.noteAppliedP95Ms!),
          format((m) => m.peakChargedBytes! / 1024 ** 2),
          format((m) => m.peakSampledRssBytes! / 1024 ** 2),
          format((m) => m.scheduling!.peakHttpRequests),
          format((m) => m.scheduling!.targetChanges),
        ];
        text += `| ${scenario.id} | ${label} | ${values.join(" | ")} |\n`;
      }
    }
  }
  if (current.scenarios.some((group) => isMemoryScenario(group.scenario))) {
    text += "\n### Median sampled client peaks (MiB)\n\n";
    text +=
      "| Scenario | Run | Scan RSS | Scan buffers | Transfer RSS | Transfer buffers |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
    for (const [index, report] of reports.entries()) {
      const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
      for (const { scenario, samples } of report.scenarios) {
        if (!isMemoryScenario(scenario)) continue;
        const measured = samples.filter((s) => !s.rehearsal && s.status === "passed");
        const mib = (key: keyof Metrics) => {
          const value = median(
            measured.flatMap((s) => {
              const bytes = s.metrics?.[key];
              return typeof bytes === "number" ? [bytes] : [];
            }),
          );
          return value === null ? "—" : (value / 1024 ** 2).toFixed(1);
        };
        const scan =
          scenario.operation === "push"
            ? [mib("scanPeakRssBytes"), mib("scanPeakArrayBuffersBytes")]
            : ["—", "—"];
        text += `| ${scenario.id} | ${label} | ${scan.join(" | ")} | ${mib("peakSampledRssBytes")} | ${mib("peakArrayBuffersBytes")} |\n`;
      }
    }
    text +=
      "\nRSS includes the entire client process. Buffers are ArrayBuffer allocations. Peaks can occur at different times.\n";
  }
  for (const [i, report] of reports.entries())
    text += `\n${reports.length === 2 ? (i ? "Candidate" : "Base") : "Source"}: ${report.source.commit}${report.source.server ? " (" + report.source.server + ")" : ""}${report.source.dirtyHash ? ` (working tree ${report.source.dirtyHash.slice(0, 12)})` : ""}\n`;
  return text;
}
