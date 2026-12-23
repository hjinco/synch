import type { SyncEngine } from "@synch/sync-runtime/testing";

type AdmissionHost = Pick<SyncEngine, "enableAdmissionMetrics" | "admissionMetrics">;
type AdmissionMetrics = NonNullable<ReturnType<SyncEngine["admissionMetrics"]>>;

function copyTiming({
  calls,
  waitMs,
  serviceMs,
}: NonNullable<AdmissionMetrics["stageTimings"]>["cpu"]) {
  return { calls, waitMs, serviceMs };
}

/** Per-run observations. No file contents or identifiers are included in reports. */
export class SyncMetrics {
  private admissionHost?: AdmissionHost;
  private admission?: AdmissionMetrics;
  private startedAt = 0;
  private totalMs = 0;
  private firstCommitAckMs: number | null = null;
  private firstNoteCommitAckMs: number | null = null;
  private readonly completed = new Map<string, number>();
  private uploadCompletedMs: number | null = null;
  private readonly transfers: number[] = [];
  private readonly commits: number[] = [];
  private readonly saves = new Map<string, number>();
  private readonly editLatencies: number[] = [];
  private readonly uploadDispatches: number[] = [];
  private uploadRequests = 0;
  private uploadedBytes = 0;
  private initialRssBytes = 0;
  private peakSampledRssBytes = 0;
  private peakArrayBuffersBytes = 0;
  private peakHeapUsedBytes = 0;
  private sampler: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly rss: () => number = () => process.memoryUsage.rss(),
  ) {}

  startTransfer(host: AdmissionHost): void {
    host.enableAdmissionMetrics();
    this.admissionHost = host;
    this.start();
  }

  start(): void {
    this.startedAt = this.now();
    this.initialRssBytes = this.rss();
    this.peakSampledRssBytes = this.initialRssBytes;
    this.sampleMemory();
    this.sampler = setInterval(() => this.sampleMemory(), 20);
  }

  stop(): void {
    this.totalMs = this.elapsed();
    clearInterval(this.sampler);
    this.sampleMemory();
    const host = this.admissionHost;
    if (!host) return;
    this.admissionHost = undefined;
    const admission = host.admissionMetrics();
    if (!admission) throw new Error("Missing admission metrics");
    // Keep only the measured values, even if the host reuses its result object.
    this.admission = {
      peakChargedBytes: admission.peakChargedBytes,
      peakRetainedBytes: admission.peakRetainedBytes,
      peakPendingAdmissions: admission.peakPendingAdmissions,
      peakLegacyOverageBytes: admission.peakLegacyOverageBytes,
      peakExclusiveOverageBytes: admission.peakExclusiveOverageBytes,
      admissionGrants: admission.admissionGrants,
      admissionWaits: admission.admissionWaits,
      admissionCancellations: admission.admissionCancellations,
      cacheEvictions: admission.cacheEvictions,
    };
    const { scheduling, stageTimings, local, planning } = admission;
    if (local) {
      const { scanFiles, scanBytes, scanReadMs, scanDigestMs, cpuChanges, diskChanges } = local;
      this.admission.local = {
        scanFiles,
        scanBytes,
        scanReadMs,
        scanDigestMs,
        cpuChanges,
        diskChanges,
      };
    }
    if (planning) {
      const { calls, bytes, discardedBytes, peakReadBytes, windowChanges } = planning;
      this.admission.planning = { calls, bytes, discardedBytes, peakReadBytes, windowChanges };
    }
    if (scheduling) {
      this.admission.scheduling = {
        peakCpuJobs: scheduling.peakCpuJobs,
        peakDiskReads: scheduling.peakDiskReads,
        peakHttpRequests: scheduling.peakHttpRequests,
        peakBulkHttpRequests: scheduling.peakBulkHttpRequests,
        peakBulkPayloads: scheduling.peakBulkPayloads,
        peakProtectedPayloads: scheduling.peakProtectedPayloads,
        peakWaitingPayloads: scheduling.peakWaitingPayloads,
        targetChanges: scheduling.targetChanges,
      };
    }
    if (stageTimings) {
      this.admission.stageTimings = {
        cpu: copyTiming(stageTimings.cpu),
        disk: copyTiming(stageTimings.disk),
        readAndHash: copyTiming(stageTimings.readAndHash),
        http: copyTiming(stageTimings.http),
      };
    }
  }

  transferStarted(items: number): void {
    this.transfers.push(items);
  }

  editStarted(path: string): void {
    this.saves.set(path, this.elapsed());
  }

  // Observe the HTTP handoff before the bandwidth model queues the body.
  // The transport counts requests separately after that delay.
  uploadDispatched(): void {
    this.uploadDispatches.push(this.elapsed());
  }

  uploadStarted(bytes: number): void {
    this.uploadRequests += 1;
    this.uploadedBytes += bytes;
  }

  attachmentUploadCompleted(): void {
    this.uploadCompletedMs = this.elapsed();
  }

  commitStarted(items = 1): void {
    this.commits.push(items);
  }

  commitAcknowledged(note = false): void {
    if (note) this.firstNoteCommitAckMs ??= this.elapsed();
    this.firstCommitAckMs ??= this.elapsed();
  }

  /** Returns true once for each background file completed. */
  fileCompleted(path: string): boolean {
    // Count a file once even if an acknowledgement is replayed.
    if (this.completed.has(path)) return false;
    const time = this.elapsed();
    this.completed.set(path, time);
    const saved = this.saves.get(path);
    if (saved !== undefined) this.editLatencies.push(time - saved);
    return saved === undefined;
  }

  snapshot() {
    const all = [...this.completed.values()];
    const dispatches = this.uploadDispatches;
    const gaps = dispatches.slice(1).map((time, i) => time - dispatches[i]);
    const notes: number[] = [];
    let attachment: number | undefined;
    for (const [path, time] of this.completed) {
      if (path.endsWith(".md")) notes.push(time);
      else attachment ??= time;
    }
    return {
      ...structuredClone(this.admission),
      totalMs: this.totalMs,
      firstNoteCommitAckMs: this.firstNoteCommitAckMs,
      firstCommitAckMs: this.firstCommitAckMs,
      firstNoteAppliedMs: notes.at(0) ?? null,
      firstAttachmentAppliedMs: attachment ?? null,
      notesBeforeFirstAttachment:
        attachment === undefined ? null : notes.filter((t) => t < attachment).length,
      fileAppliedP95Ms: percentile(all, 0.95),
      noteAppliedP95Ms: percentile(notes, 0.95),
      filesApplied: all.length,
      notesAppliedBeforeAttachmentUploadCompleted:
        this.uploadCompletedMs === null
          ? null
          : notes.filter((time) => time < this.uploadCompletedMs!).length,
      uploadCompletedMs: this.uploadCompletedMs,
      firstUploadDispatchMs: dispatches.at(0) ?? null,
      lastUploadDispatchMs: dispatches.at(-1) ?? null,
      uploadDispatchGapP95Ms: percentile(gaps, 0.95),
      uploadDispatchGapMaxMs: gaps.length ? gaps.reduce((a, b) => Math.max(a, b)) : null,
      uploadRequests: this.uploadRequests,
      uploadedBytes: this.uploadedBytes,
      commitRequests: this.commits.length,
      transferItemsP50: percentile(this.transfers, 0.5),
      transferItemsP95: percentile(this.transfers, 0.95),
      commitItemsP95: percentile(this.commits, 0.95),
      priorityEdits: this.editLatencies.length,
      priorityEditP95Ms: percentile(this.editLatencies, 0.95),
      peakArrayBuffersBytes: this.peakArrayBuffersBytes,
      peakHeapUsedBytes: this.peakHeapUsedBytes,
      initialRssBytes: this.initialRssBytes,
      peakSampledRssBytes: this.peakSampledRssBytes,
      sampledRssIncreaseBytes: this.peakSampledRssBytes - this.initialRssBytes,
    };
  }

  private elapsed(): number {
    return this.now() - this.startedAt;
  }
  private sampleMemory(): void {
    const memory = process.memoryUsage();
    this.peakArrayBuffersBytes = Math.max(this.peakArrayBuffersBytes, memory.arrayBuffers);
    this.peakHeapUsedBytes = Math.max(this.peakHeapUsedBytes, memory.heapUsed);
    this.peakSampledRssBytes = Math.max(this.peakSampledRssBytes, this.rss());
  }
}

function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
