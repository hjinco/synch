import { createSyncAccess } from "@synch/sync-transport/access";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import { benchmarkSelection } from "./selection";
import { createSyncEngine, InMemorySyncStore } from "@synch/sync-runtime/testing";
import type { Fixture } from "./fixtures";
import { SyncMetrics } from "./metrics";
import { FilesystemVault } from "./vault";

class ScanVault extends FilesystemVault {
  readonly counters = { listMs: 0, readCalls: 0, readBytes: 0, statCalls: 0 };

  override async listFiles() {
    const start = performance.now();
    const files = await super.listFiles();
    this.counters.listMs += performance.now() - start;
    return files;
  }

  override async statFile(path: string) {
    this.counters.statCalls++;
    return super.statFile(path);
  }

  override async readBytes(path: string) {
    const bytes = await super.readBytes(path);
    this.counters.readCalls++;
    this.counters.readBytes += bytes.byteLength;
    return bytes;
  }
}

class ScanStore extends InMemorySyncStore {
  private readonly ids = new Set<string>();
  readonly counters = { storeTransactions: 0, storeRowsWritten: 0, storeWriteMs: 0 };
  readonly phases: Record<string, number> = {};
  private previous: { phase: string; start: number } | undefined;

  // Older Wasm builds do not emit phase boundaries.
  reconcilePhase(phase: string) {
    const now = performance.now();
    if (this.previous) {
      const { phase: key, start } = this.previous;
      this.phases[key] = (this.phases[key] ?? 0) + (now - start);
    }
    this.previous = phase === "done" ? undefined : { phase, start: now };
  }

  override async transactEntries(...[reads, decide]: Parameters<InMemorySyncStore["transactEntries"]>) {
    const start = performance.now();
    // The test store scans its entire table for each ID. Index misses to avoid
    // a quadratic benchmark artifact when inserting thousands of new files.
    const missing = reads.entries.map(q => q !== "all" && "id" in q && !this.ids.has(q.id));
    const entries = reads.entries.filter((_, i) => !missing[i]);
    const committed = await super.transactEntries({ ...reads, entries }, (rows, hashes) => {
      let index = 0;
      const writes = decide(missing.map(absent => absent ? [] : rows[index++]), hashes);
      if (writes) {
        for (const id of writes.remove) this.ids.delete(id);
        for (const row of writes.put) this.ids.add(row.entryId);
        this.counters.storeRowsWritten += writes.put.length;
      }
      return writes;
    });
    this.counters.storeTransactions++;
    this.counters.storeWriteMs += performance.now() - start;
    return committed;
  }
}

function unexpected(): never {
  throw new Error("Unexpected network or sync activity during local reconcile");
}

async function seedClean(store: ScanStore, directory: string, fixture: Fixture) {
  const files = await new FilesystemVault(directory).listFiles();
  const hashes = new Map(fixture.entries.map(e => [e.path, e.hash]));
  for (const file of files) {
    const hash = hashes.get(file.path);
    if (!hash) throw new Error("Unexpected file in reopen fixture");
    await store.upsertEntry({
      entryId: crypto.randomUUID(), path: file.path, revision: 1, deleted: false,
      blobId: crypto.randomUUID(), hash, updatedAt: 1,
      localSize: file.size, localMtime: file.mtime,
    });
  }
  store.counters.storeTransactions = 0;
  store.counters.storeRowsWritten = 0;
  store.counters.storeWriteMs = 0;
}

async function verifyEntries(store: ScanStore, fixture: Fixture, reopen: boolean) {
  const remaining = new Map(fixture.entries.map(e => [e.path, e.hash]));
  const mutations = new Set<string>();
  const [rows] = await store.readEntries(["all"]);
  for (const row of rows) {
    const path = row.localPath;
    if (!path || !row.localKnown || row.localDeleted || row.localHash !== remaining.get(path) || !remaining.delete(path)) {
      throw new Error("Unexpected local path or hash after reconcile");
    }
    if (reopen) {
      if (row.dirty || row.pendingMutationId || row.remoteHash !== row.localHash || row.remotePath !== path) {
        throw new Error("Unexpected changes to a clean entry");
      }
      continue;
    }
    if (!row.dirty || !row.pendingMutationId || mutations.has(row.pendingMutationId) ||
        !row.pendingEncryptedMetadata || row.pendingBaseRevision !== 0 ||
        row.pendingStatus !== "pending" || row.pendingOp !== "upsert" || row.pendingHash !== row.localHash) {
      throw new Error("Incorrect pending mutation after reconcile");
    }
    mutations.add(row.pendingMutationId);
  }
  if (remaining.size) throw new Error("Missing local entries after reconcile");
}

export async function measureReconcile(directory: string, fixture: Fixture) {
  const started = performance.now();
  const reopen = fixture.kind === "reopen-unchanged-10k";
  const vault = new ScanVault(directory);
  const store = new ScanStore();
  if (reopen) await seedClean(store, directory, fixture);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const runtime = createSyncEngine({
    ...createSyncAccess({
      getApiBaseUrl: () => "https://offline.invalid", getSyncToken: unexpected,
      invalidateSyncToken: unexpected, httpClient: { request: unexpected },
    }),
    createWebSocket: unexpected, isOffline: () => true, shouldDeferSyncWork: () => true,
    vaultAdapter: vault, vaultConfigSource: { listFiles: async () => [] }, changeSource: { start() {} },
    getRemoteVaultKey: () => key, getConfigDir: () => ".obsidian",
    ...benchmarkSelection,
    hasActiveRemoteVaultSession: () => true, diagnostics: new InMemorySyncDiagnostics("benchmark"),
    onSyncError: unexpected, notifySyncConflict: unexpected, notifyRollbackDetected: unexpected,
    setSyncProgress() {}, setSyncStatus() {}, setStorageStatus() {},
  });
  try {
    await runtime.attachVault(store, "vault-1");
    const metrics = new SyncMetrics();
    const preparationMs = performance.now() - started;
    // Include stalls at either boundary, even when the scan resolves before the next tick.
    let previous = performance.now(), maxEventLoopDelayMs = 0;
    const tick = () => {
      const now = performance.now();
      maxEventLoopDelayMs = Math.max(maxEventLoopDelayMs, now - previous - 10);
      previous = now;
    };
    const timer = setInterval(tick, 10);
    metrics.start();
    let result;
    try {
      result = await runtime.reconcileOnce();
    } finally {
      clearInterval(timer);
      tick();
      metrics.stop();
    }
    const verification = performance.now();
    if (result.filesScanned !== fixture.entries.length || result.filesQueuedForDelete !== 0 ||
        result.filesQueuedForUpsert !== (reopen ? 0 : fixture.entries.length)) {
      throw new Error("Unexpected reconcile scan counts");
    }
    await verifyEntries(store, fixture, reopen);
    const { totalMs, sampledRssIncreaseBytes, peakSampledRssBytes, peakArrayBuffersBytes, peakHeapUsedBytes } = metrics.snapshot();
    return {
      preparationMs, verificationMs: performance.now() - verification,
      totalMs, sampledRssIncreaseBytes, peakSampledRssBytes, peakArrayBuffersBytes, peakHeapUsedBytes,
      maxEventLoopDelayMs, filesApplied: 0, ...result, ...vault.counters, ...store.counters, ...store.phases,
    };
  } finally {
    await runtime.dispose();
  }
}
