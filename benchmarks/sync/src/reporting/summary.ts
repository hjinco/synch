import type { Comparison, Report, Sample } from "./report.ts";

export function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b),
    middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Pair adjacent runs in execution order. A median of ratios can differ from a ratio of medians. */
export function paired(base: number[], candidate: number[]) {
  if (base.length === 0 || base.length !== candidate.length || base.some((value) => value <= 0))
    return null;
  const changes = base.map((value, i) => (candidate[i] / value - 1) * 100);
  if (changes.some((n) => !Number.isFinite(n))) return null;
  return {
    delta: median(changes)!,
    absolute: median(changes.map(Math.abs))!,
    faster: changes.filter((n) => n < 0).length,
    tied: changes.filter((n) => n === 0).length,
    slower: changes.filter((n) => n > 0).length,
  };
}

type Read = (s: Sample) => number | null | undefined;
function format(samples: Sample[], read: Read, divisor = 1) {
  const values = samples.map(read).filter((v): v is number => typeof v === "number");
  return values.length && values.length === samples.length
    ? (median(values)! / divisor).toFixed(1)
    : "—";
}

export function measured(samples: Sample[]) {
  return samples.filter((s) => !s.rehearsal && s.status === "passed");
}

export function renderCosts(input: Report | Comparison, reports: Report[]) {
  if (
    !reports.some(
      (report) =>
        report.timings ||
        report.scenarios.some((g) => g.samples.some((s) => s.wallMs !== undefined)),
    )
  )
    return "";
  let text = "\n### Elapsed time (real ms)\n\n";
  if (input.kind === "comparison" && input.wallMs !== undefined)
    text += `Comparison total ${input.wallMs.toFixed(1)} ms. `;
  for (const [i, { timings }] of reports.entries())
    if (timings) {
      const label = reports.length === 1 ? "Run" : i ? "Candidate" : "Base";
      text += `${label} took ${timings.wallMs.toFixed(1)} ms including ${timings.buildMs.toFixed(1)} ms for builds. `;
    }
  text +=
    "\n\n| Client | Scenario | Run | Setup | Measured | Verify | Sample wall | Seed sum | Snapshot sum | Restore sum |\n";
  text += "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [i, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : i ? "Candidate" : "Base";
    for (const { client, scenario, samples } of report.scenarios) {
      const runs = measured(samples);
      const sum = (key: "seed" | "snapshot" | "restore") => {
        const values = samples.flatMap((s) => s.preparationPhasesMs?.[key] ?? []);
        return values.length ? values.reduce((a, b) => a + b, 0).toFixed(1) : "—";
      };
      text +=
        "| " +
        [
          client ?? "node-wasm",
          scenario.id,
          label,
          format(runs, (s) => s.preparationMs),
          format(runs, (s) => s.metrics!.totalMs),
          format(runs, (s) => s.verificationMs),
          format(runs, (s) => s.wallMs),
          sum("seed"),
          sum("snapshot"),
          sum("restore"),
        ].join(" | ") +
        " |\n";
    }
  }
  return (
    text +
    "\nMedians exclude rehearsals. Sample wall includes process overhead and cleanup. Phase sums include rehearsals and are part of setup.\n"
  );
}

export function renderWork(reports: Report[]) {
  if (!reports[0].scenarios.some((g) => g.scenario.plan)) return "";
  const simulation = reports[0].runtime === "simulation";
  let text = `\n### Work and latency medians (${simulation ? "virtual" : "real"} ms)\n\n`;
  text +=
    "| Scenario | Run | First note | Note p95 | Save p95 | First new file after resume | First attachment | Notes before it | Files/s | MiB/s | Peak charged KiB |\n";
  text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  let traffic =
    "\n| Scenario | Run | HTTP | Pages | Uploads | Downloads | Body items p95 | Commits | Uploaded bytes | Downloaded bytes |\n";
  traffic += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  let io =
    "\n| Scenario | Run | Scanned | Stats | Reads | Read bytes | Writes | Written bytes | Transactions | ID-only reads | Rows read | Rows written |\n";
  io += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  let watch = "";
  let uploads = "";
  for (const [i, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : i ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const runs = measured(samples);
      const f = (read: Read, divisor = 1) => format(runs, read, divisor);
      const row = (...cells: string[]) =>
        "| " + [scenario.id, label, ...cells].join(" | ") + " |\n";
      if (scenario.plan?.workload === "watch-create") {
        watch ||=
          "\n| Scenario | Run | Create events (ms) | Events and sync (ms) |\n| --- | --- | ---: | ---: |\n";
        watch += row(
          f((s) => s.metrics!.watchMs),
          f((s) => s.metrics!.totalMs),
        );
      }
      if (runs.some((s) => s.metrics!.firstUploadDispatchMs != null)) {
        uploads ||=
          "\n| Scenario | Run | First PUT (ms) | Last PUT (ms) | PUT interval p95 (ms) | Longest interval (ms) |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
        uploads += row(
          f((s) => s.metrics!.firstUploadDispatchMs),
          f((s) => s.metrics!.lastUploadDispatchMs),
          f((s) => s.metrics!.uploadDispatchGapP95Ms),
          f((s) => s.metrics!.uploadDispatchGapMaxMs),
        );
      }
      const first = scenario.operation === "push" ? "firstNoteCommitAckMs" : "firstNoteAppliedMs";
      text += row(
        f((s) => s.metrics![first]),
        f((s) => s.metrics!.noteAppliedP95Ms),
        f((s) => s.metrics!.priorityEditP95Ms),
        f((s) => s.metrics!.resumeToFirstFileMs),
        f((s) => s.metrics!.firstAttachmentAppliedMs),
        f((s) => s.metrics!.notesBeforeFirstAttachment),
        f((s) => s.metrics!.filesPerSec),
        f((s) => s.metrics!.effectiveMiBPerSec),
        f((s) => s.metrics!.peakChargedBytes, 1024),
      );
      traffic += row(
        f((s) => s.metrics!.httpRequests),
        f((s) => s.metrics!.pageRequests),
        f((s) => s.metrics!.uploadRequests),
        f((s) => s.metrics!.downloadRequests),
        f((s) => s.metrics!.transferItemsP95),
        f((s) => s.metrics!.commitRequests),
        f((s) => s.metrics!.uploadedBytes),
        f((s) => s.metrics!.downloadedBytes),
      );
      io += row(
        f((s) => s.metrics!.filesScanned),
        f((s) => s.metrics!.statCalls),
        f((s) => s.metrics!.readCalls),
        f((s) => s.metrics!.readBytes),
        f((s) => s.metrics!.writeCalls),
        f((s) => s.metrics!.writtenBytes),
        f((s) => s.metrics!.storeTransactions),
        f((s) => s.metrics!.idReadCalls),
        f((s) => s.metrics!.storeRowsRead),
        f((s) => s.metrics!.storeRowsWritten),
      );
    }
  }
  return (
    text +
    traffic +
    io +
    watch +
    uploads +
    "\nFirst note measures push acknowledgement or local application. PUT times measure handoff to the HTTP client before bandwidth shaping. Transfer bytes count encrypted bodies. Dashes indicate missing or inapplicable measurements.\n"
  );
}

export function renderRecovery(reports: Report[]) {
  if (!reports[0].scenarios.some((g) => g.scenario.plan?.fault)) return "";
  let text = "\n### Fault recovery (medians)\n\n";
  text +=
    "| Scenario | Run | Fault | Trigger ms | First recovered file ms | Convergence ms | Retries | Extra upload bytes | Extra download bytes | Commit attempts | Accepted revisions |\n";
  text += "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const fault = scenario.plan?.fault;
      if (!fault) continue;
      const runs = measured(samples);
      const f = (read: Read) => format(runs, read);
      text +=
        "| " +
        [
          scenario.id,
          label,
          fault.kind + " #" + fault.at,
          f((s) => s.metrics!.faultAtMs),
          f((s) => s.metrics!.firstRecoveredFileMs),
          f((s) => s.metrics!.convergenceMs),
          f((s) => s.metrics!.retryCount),
          f((s) => s.metrics!.duplicateUploadBytes),
          f((s) => s.metrics!.duplicateDownloadBytes),
          f((s) => s.metrics!.commitAttempts),
          f((s) => s.metrics!.acceptedRevisions),
        ].join(" | ") +
        " |\n";
    }
  }
  return (
    text +
    "\nRecovery times start at the fault in virtual time. Extra bytes compare encrypted traffic, including interrupted bodies, with a separate fault-free run. Replay files are in the .replays directory beside the report.\n"
  );
}

export function renderTraces(reports: Report[]) {
  if (!reports[0].options.trace) return "";
  let text = "\n### Performance traces (median ms)\n\n";
  text +=
    "| Scenario | Revision | Engine queue wait | Engine service | I/O queue wait | I/O service | Critical path | Path operations | Cancelled | Host poll | API + IPC |\n";
  text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const passed = measured(samples);
      const stage = (field: "waitMs" | "serviceMs") =>
        format(passed, (s) => {
          const timings = s.metrics!.stageTimings;
          return timings && Object.values(timings).reduce((sum, t) => sum + t[field], 0);
        });
      const trace = (key: keyof NonNullable<Sample["trace"]>) =>
        format(passed, (s) => s.trace![key]);
      text +=
        "| " +
        [
          scenario.id,
          label,
          stage("waitMs"),
          stage("serviceMs"),
          trace("queueMs"),
          trace("serviceMs"),
          trace("criticalMs"),
          trace("criticalOperations"),
          trace("cancelled"),
          trace("hostPollMs"),
          trace("apiIpcMs"),
        ].join(" | ") +
        " |\n";
    }
  }
  return (
    text +
    "\nEngine and host I/O totals overlap. The critical path follows the longest observed virtual dispatch chain. Host poll time includes synchronous API calls. Measured traces are in the .traces directory beside the report.\n"
  );
}

export function renderResources(reports: Report[]) {
  if (
    !reports.some((r) =>
      r.scenarios.some((g) =>
        g.samples.some(
          (s) =>
            s.metrics?.serverRequests !== undefined ||
            s.metrics?.peakModelBytes !== undefined ||
            s.metrics?.apiIpcMs !== undefined,
        ),
      ),
    )
  )
    return "";
  let text = "\n### Simulated resources (medians)\n\n";
  text +=
    "| Scenario | Revision | Requests | Server peak | Queue ms | Processing ms | Storage ms | Peak MiB incl. pressure | Released MiB | API + IPC real ms |\n";
  text += "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  for (const [index, report] of reports.entries()) {
    const label = reports.length === 1 ? "Run" : index ? "Candidate" : "Base";
    for (const { scenario, samples } of report.scenarios) {
      const runs = measured(samples);
      text +=
        "| " +
        [
          scenario.id,
          label,
          format(runs, (s) => s.metrics!.serverRequests),
          format(runs, (s) => s.metrics!.peakServerRequests),
          format(runs, (s) => s.metrics!.serverQueueMs),
          format(runs, (s) => s.metrics!.serverProcessingMs),
          format(runs, (s) => s.metrics!.serverStorageMs),
          format(runs, (s) => s.metrics!.peakModelBytes, 1024 ** 2),
          format(runs, (s) => s.metrics!.modelReleasedBytes, 1024 ** 2),
          format(runs, (s) => s.metrics!.apiIpcMs),
        ].join(" | ") +
        " |\n";
    }
  }
  return (
    text +
    "\nServer wait and service totals use virtual time. API and IPC use host time. Released bytes count the full sample.\n"
  );
}
