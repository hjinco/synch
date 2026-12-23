import { afterEach, describe, expect, it, vi } from "bun:test";
import { SyncMetrics } from "./metrics";

afterEach(() => vi.useRealTimers());

describe("local admission measurements", () => {
  it("takes one transfer snapshot and copies only aggregate fields, including zeros", () => {
    const metrics = new SyncMetrics();
    const timing = { calls: 4, waitMs: 12, serviceMs: 34 };
    const counters = {
      peakChargedBytes: 70,
      peakRetainedBytes: 20,
      peakPendingAdmissions: 3,
      peakLegacyOverageBytes: 2,
      peakExclusiveOverageBytes: 7,
      admissionGrants: 4,
      admissionWaits: 5,
      admissionCancellations: 0,
      cacheEvictions: 6,
      scheduling: {
        peakCpuJobs: 1,
        peakDiskReads: 2,
        peakHttpRequests: 3,
        peakBulkHttpRequests: 2,
        peakBulkPayloads: 2,
        peakProtectedPayloads: 1,
        peakWaitingPayloads: 4,
        targetChanges: 0,
      },
      local: {
        scanFiles: 3,
        scanBytes: 100,
        scanReadMs: 1,
        scanDigestMs: 2,
        cpuChanges: 1,
        diskChanges: 0,
      },
      planning: { calls: 3, bytes: 100, discardedBytes: 5, peakReadBytes: 50, windowChanges: 1 },
      stageTimings: { cpu: timing, disk: timing, readAndHash: timing, http: timing },
    };
    const live = {
      ...counters,
      path: "private.md",
      vaultId: "private",
      entryId: 42,
      local: { ...counters.local, path: "private" },
      planning: { ...counters.planning, id: "private" },
      scheduling: { ...counters.scheduling, vaultId: "private" },
      stageTimings: { ...counters.stageTimings, http: { ...timing, path: "private.md" } },
    };
    const events: string[] = [];
    metrics.startTransfer({
      enableAdmissionMetrics() {
        events.push("enable");
      },
      admissionMetrics() {
        events.push("read");
        return live;
      },
    });
    expect(events).toEqual(["enable"]);
    metrics.fileCompleted("private.md");
    metrics.stop();
    live.admissionGrants++;
    live.scheduling.targetChanges++;
    live.stageTimings.http.calls++;
    const snapshot = metrics.snapshot();
    const existing = new SyncMetrics().snapshot();
    expect(
      Object.fromEntries(Object.entries(snapshot).filter(([key]) => !(key in existing))),
    ).toEqual(counters);
    expect(JSON.stringify(snapshot)).not.toContain("private");
    expect(metrics.snapshot()).toEqual(snapshot);
    snapshot.scheduling!.peakCpuJobs++;
    snapshot.stageTimings!.http.calls++;
    expect(metrics.snapshot()).toMatchObject(counters);
    expect(events).toEqual(["enable", "read"]);
  });

  it("fails a transfer when the enabled budget returns no measurements", () => {
    const metrics = new SyncMetrics();
    metrics.startTransfer({ enableAdmissionMetrics() {}, admissionMetrics: () => undefined });
    expect(() => metrics.stop()).toThrow("Missing admission metrics");
  });

  it("keeps transfer measurements out of scans", () => {
    const scan = new SyncMetrics();
    scan.start();
    scan.stop();
    expect(scan.snapshot()).not.toHaveProperty("peakChargedBytes");
    expect(scan.snapshot()).not.toHaveProperty("admissionGrants");
  });
});

describe("push benchmark observations", () => {
  it("separates HTTP dispatch from network delays and keeps simultaneous starts", () => {
    let clock = 1000;
    const metrics = new SyncMetrics(() => clock);
    metrics.start();
    clock += 40;
    metrics.uploadDispatched();
    expect(metrics.snapshot()).toMatchObject({
      firstUploadDispatchMs: 40,
      lastUploadDispatchMs: 40,
      uploadDispatchGapP95Ms: null,
      uploadDispatchGapMaxMs: null,
    });
    for (let gap = 0; gap < 20; gap++) {
      clock += gap;
      metrics.uploadDispatched();
    }
    clock += 600;
    for (let i = 0; i <= 20; i++) metrics.uploadStarted(4096);
    metrics.stop();
    expect(metrics.snapshot()).toMatchObject({
      firstUploadDispatchMs: 40,
      lastUploadDispatchMs: 230,
      uploadDispatchGapP95Ms: 18,
      uploadDispatchGapMaxMs: 19,
      uploadRequests: 21,
      totalMs: 830,
    });
  });

  it("measures from run start, separates notes, and ignores replayed completions", () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const metrics = new SyncMetrics(
      () => clock,
      () => 1024,
    );
    metrics.start();
    clock += 40;
    metrics.uploadStarted(100);
    metrics.commitStarted();
    metrics.commitAcknowledged();
    clock += 10;
    metrics.fileCompleted("note.md");
    clock += 50;
    metrics.attachmentUploadCompleted();
    clock += 20;
    metrics.commitAcknowledged(true);
    metrics.fileCompleted("attachment.bin");
    metrics.fileCompleted("note.md");
    clock += 10;
    metrics.stop();
    expect(metrics.snapshot()).toMatchObject({
      totalMs: 130,
      firstCommitAckMs: 40,
      firstNoteCommitAckMs: 120,
      firstNoteAppliedMs: 50,
      noteAppliedP95Ms: 50,
      fileAppliedP95Ms: 120,
      firstAttachmentAppliedMs: 120,
      notesBeforeFirstAttachment: 1,
      filesApplied: 2,
      notesAppliedBeforeAttachmentUploadCompleted: 1,
      uploadCompletedMs: 100,
      uploadRequests: 1,
      uploadedBytes: 100,
      commitRequests: 1,
    });
  });

  it("reports nearest-rank p95 across files rather than across commit batches", () => {
    vi.useFakeTimers();
    let clock = 0;
    const metrics = new SyncMetrics(
      () => clock,
      () => 0,
    );
    metrics.start();
    for (clock = 1; clock <= 20; clock += 1) metrics.fileCompleted(`${clock}.md`);
    metrics.stop();
    expect(metrics.snapshot().noteAppliedP95Ms).toBe(19);
  });

  it("samples process RSS only during the run and reports missing timings as null", () => {
    vi.useFakeTimers();
    let rss = 100;
    const metrics = new SyncMetrics(
      () => performance.now(),
      () => rss,
    );
    metrics.start();
    rss = 300;
    vi.advanceTimersByTime(20);
    rss = 150;
    metrics.stop();
    rss = 500;
    vi.advanceTimersByTime(100);
    expect(metrics.snapshot()).toMatchObject({
      initialRssBytes: 100,
      peakSampledRssBytes: 300,
      sampledRssIncreaseBytes: 200,
      firstCommitAckMs: null,
      firstUploadDispatchMs: null,
      lastUploadDispatchMs: null,
      uploadDispatchGapP95Ms: null,
      uploadDispatchGapMaxMs: null,
      firstNoteAppliedMs: null,
      fileAppliedP95Ms: null,
      notesAppliedBeforeAttachmentUploadCompleted: null,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("measures items per request and latency from the foreground save, ignoring replays", () => {
  let clock = 0;
  const metrics = new SyncMetrics(() => clock);
  metrics.start();
  for (const size of [1, 16, 4]) metrics.transferStarted(size);
  metrics.commitStarted(8);
  clock = 120;
  metrics.editStarted("saved.md");
  clock = 150;
  metrics.fileCompleted("saved.md");
  clock = 400;
  metrics.fileCompleted("saved.md");
  metrics.stop();
  expect(metrics.snapshot()).toMatchObject({
    priorityEdits: 1,
    priorityEditP95Ms: 30,
    transferItemsP50: 4,
    transferItemsP95: 16,
    commitItemsP95: 8,
  });
});
