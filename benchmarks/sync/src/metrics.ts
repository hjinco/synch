import type { SyncEngine } from "@synch/sync-runtime/testing";

type AdmissionHost = Pick<SyncEngine, "enableAdmissionMetrics" | "admissionMetrics">;
type AdmissionMetrics = NonNullable<ReturnType<SyncEngine["admissionMetrics"]>>;

function copyTiming({ calls, waitMs, serviceMs }: NonNullable<AdmissionMetrics["stageTimings"]>["cpu"]) {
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
  private uploadRequests = 0;
  private uploadedBytes = 0;
  private commitRequests = 0;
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
      this.admission.local = { scanFiles, scanBytes, scanReadMs, scanDigestMs, cpuChanges, diskChanges };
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

  uploadStarted(bytes: number): void {
    this.uploadRequests += 1;
    this.uploadedBytes += bytes;
  }

  attachmentUploadCompleted(): void {
    this.uploadCompletedMs = this.elapsed();
  }

  commitStarted(): void {
    this.commitRequests += 1;
  }

  commitAcknowledged(note = false): void {
    if (note) this.firstNoteCommitAckMs ??= this.elapsed();
    this.firstCommitAckMs ??= this.elapsed();
  }

  fileCompleted(path: string): void {
    // Count a file once even if an acknowledgement is replayed.
    if (!this.completed.has(path)) this.completed.set(path, this.elapsed());
  }

  snapshot() {
    const all = [...this.completed.values()];
    const notes = [...this.completed]
      .filter(([path]) => path.endsWith(".md"))
      .map(([, time]) => time);
    return {
      ...structuredClone(this.admission),
      totalMs: this.totalMs,
      firstNoteCommitAckMs: this.firstNoteCommitAckMs,
      firstCommitAckMs: this.firstCommitAckMs,
      firstNoteAppliedMs: notes.length ? Math.min(...notes) : null,
      fileAppliedP95Ms: percentile95(all),
      noteAppliedP95Ms: percentile95(notes),
      filesApplied: all.length,
      notesAppliedBeforeAttachmentUploadCompleted: this.uploadCompletedMs === null
        ? null
        : notes.filter((time) => time < this.uploadCompletedMs!).length,
      uploadCompletedMs: this.uploadCompletedMs,
      uploadRequests: this.uploadRequests,
      uploadedBytes: this.uploadedBytes,
      commitRequests: this.commitRequests,
      peakArrayBuffersBytes: this.peakArrayBuffersBytes,
      peakHeapUsedBytes: this.peakHeapUsedBytes,
      initialRssBytes: this.initialRssBytes,
      peakSampledRssBytes: this.peakSampledRssBytes,
      sampledRssIncreaseBytes: this.peakSampledRssBytes - this.initialRssBytes,
    };
  }

  private elapsed(): number { return this.now() - this.startedAt; }
  private sampleMemory(): void {
    const memory = process.memoryUsage();
    this.peakArrayBuffersBytes = Math.max(this.peakArrayBuffersBytes, memory.arrayBuffers);
    this.peakHeapUsedBytes = Math.max(this.peakHeapUsedBytes, memory.heapUsed);
    this.peakSampledRssBytes = Math.max(this.peakSampledRssBytes, this.rss());
  }
}

function percentile95(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}
