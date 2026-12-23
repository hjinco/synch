import { benchmarkSelection } from "../measurement/selection";
import { createSyncAccess, type SyncRequestDeps } from "@synch/sync-transport/access";
import * as runtime from "@synch/sync-runtime";
import * as testing from "@synch/sync-runtime/testing";
import type { SyncEngine as SyncRuntime, SyncEngineDeps } from "@synch/sync-runtime/testing";
import { createTestSyncStore, listEntries, replaceDirtyEntry } from "@synch/sync-runtime/testing";
import type { TestVault } from "@synch/sync-testkit/account";
import { createTransport } from "@synch/sync-testkit/transport";
import { isContentTransfer, transferItems, SharedBandwidth } from "../measurement/bandwidth";
import { recipe, triggerAt } from "../../../../simulation/scenarios/catalog.ts";
import { applyChanges, bytesFor, recipesFor, movedPath, type Fixture } from "./fixtures";
import type { InitialStore } from "./initial-store";
import { FilesystemVault } from "./vault";
import { SyncMetrics } from "../measurement/metrics";
import { deviceTokens } from "./tokens";
import { directScenario, type Scenario } from "../planning/profiles";

// The comparison driver runs this same file against historical checkouts.
type LegacyConstructor = new (deps: SyncEngineDeps) => SyncRuntime;
function runtimeFactory(
  exports:
    | { createSyncRuntime: (deps: SyncEngineDeps) => SyncRuntime }
    | {
        SyncRuntime?: LegacyConstructor;
        SyncEngine?: LegacyConstructor;
      },
) {
  if ("createSyncRuntime" in exports && exports.createSyncRuntime) return exports.createSyncRuntime;
  const Runtime =
    ("SyncRuntime" in exports && exports.SyncRuntime) ||
    ("SyncEngine" in exports && exports.SyncEngine);
  if (!Runtime) throw new Error("This checkout has no supported sync runtime.");
  return (deps: SyncEngineDeps) => new Runtime(deps);
}

const createRuntime = runtimeFactory({ createSyncRuntime: testing.createSyncEngine, ...runtime });

// Older comparison checkouts expose only the transfer-level drain.
function drain(runtime: SyncRuntime | { flushDebouncedPushAndWaitForInFlight(): Promise<void> }) {
  return "drain" in runtime ? runtime.drain() : runtime.flushDebouncedPushAndWaitForInFlight();
}

// The same benchmark runs against historical checkouts that only expose setStore.
async function attachBenchmarkVault(
  runtime: SyncRuntime | { setStore(store: Device["store"]): void },
  store: Device["store"],
  remoteVaultId: string,
) {
  if ("attachVault" in runtime) return runtime.attachVault(store, remoteVaultId);
  runtime.setStore(store);
  const localVaultId = await store.readLocalVaultId();
  await store.writeSyncConnection({ localVaultId, remoteVaultId, lastPulledCursor: 0 });
  return localVaultId;
}

// Repeatable pressure during the scan only. Concurrent reads model a
// serialized disk. Concurrent digest jobs add a main-thread CPU stall.
class ScanPressure {
  private readonly active = { cpu: 0, disk: 0 };
  enabled = false;
  constructor(private readonly kind: Scenario["localWork"]) {}

  async run<T>(stage: "cpu" | "disk", work: () => Promise<T>): Promise<T> {
    if (!this.enabled || (this.kind !== "combined" && stage !== this.kind)) return work();
    const competing = this.active[stage]++ > 0;
    try {
      await delay(2);
      if (competing && stage === "disk") await delay(12);
      if (competing && stage === "cpu") {
        const until = performance.now() + 10;
        while (performance.now() < until) {
          /* controlled CPU load */
        }
      }
      return await work();
    } finally {
      this.active[stage]--;
    }
  }
}

export class Device {
  readonly vault: FilesystemVault;
  private scan = new SyncMetrics();
  private httpRequests = 0;
  private interruptAt?: number;
  private interruptedAt?: number;
  private resumeToFirstFileMs?: number;
  readonly metrics = new SyncMetrics();
  readonly runtime: SyncRuntime;
  readonly errors: string[] = [];
  private deferred = true;
  private measuring = false;
  private readonly noteIds = new Set<string>();
  private localId = "";
  private bandwidth: SharedBandwidth | undefined;
  private profile: Scenario = directScenario;
  cursor = 0;
  policy: { storageLimitBytes: number } | undefined;
  downloadRequests = 0;
  downloadedBytes = 0;
  pageRequests = 0;
  private changes?: runtime.SyncChangeSourceContext;
  private edits: { path: string; bytes: Uint8Array; after: number }[] = [];
  private readonly saves: Promise<void>[] = [];
  private completed = 0;
  private foregroundNotes?: Map<string, ReturnType<typeof recipesFor>[number]>;
  foregroundIndex?: number;
  private foregroundAt?: number;

  private async modifyInstalledNote(path: string) {
    const entry = this.foregroundNotes!.get(path);
    if (!entry || this.completed >= this.foregroundNotes!.size)
      throw new Error("Missed initial edit trigger");
    this.foregroundIndex = entry.seed;
    this.foregroundAt = this.completed;
    const bytes = await this.vault.readBytes(path);
    if (!Buffer.from(bytes).equals(bytesFor(this.profile.fixture, entry, false)))
      throw new Error("Incorrect initial note");
    await this.vault.writeBinary(path, bytesFor(this.profile.fixture, entry, true));
    await this.observe(path, "modify");
  }
  private async save(path: string, bytes: Uint8Array) {
    await this.vault.writeBinary(path, bytes);
    this.metrics.editStarted(path);
    await this.observe(path, "create");
  }
  private async observe(path: string, operation: "modify" | "create" | "rename", oldPath?: string) {
    const currentStat = () => this.vault.statFile(path);
    const file = {
      stat: await currentStat(),
      currentStat,
      readBytes: () => this.vault.readBytes(path),
    };
    const result = await this.changes!.handleLocalChange(
      operation === "rename"
        ? { operation, path, oldPath: oldPath!, fromIncluded: true, file }
        : { operation, path, file },
    );
    if (result !== "queued") throw new Error(`Failed to queue ${operation}`);
  }
  private completedFile(path: string) {
    if (!this.interruptAt && !this.metrics.fileCompleted(path)) return;
    // Drive edits from completed background files, independent of request
    // grouping and retries. A foreground save must never block a network slot.
    this.completed++;
    if (this.foregroundNotes && this.foregroundIndex === undefined) {
      this.saves.push(
        this.modifyInstalledNote(path).catch((error) => {
          this.errors.push(String(error));
        }),
      );
    }
    if (this.completed === this.interruptAt) {
      this.interruptedAt = this.completed;
      this.runtime.stopAutoSync("all-sessions");
    }
    if (this.edits.length && this.completed >= this.edits[0].after) {
      const edit = this.edits.shift()!;
      this.saves.push(
        this.save(edit.path, edit.bytes).catch((error) => {
          this.errors.push(String(error));
        }),
      );
    }
  }
  private readonly transport = createTransport({
    beforeSend: (text) => {
      const message = JSON.parse(text) as { type: string; mutations: unknown[] };
      if (!this.measuring) return;
      if (message.type === "commit_mutations") {
        this.metrics.commitStarted(message.mutations.length);
        return delay(this.profile.commitDelayMs);
      }
      if (message.type === "list_entry_states") {
        this.pageRequests++;
        return delay(this.profile.pageDelayMs);
      }
    },
    received: (text) => {
      const message = JSON.parse(text) as {
        type: string;
        policy: { storageLimitBytes: number };
        cursor?: number;
        targetCursor?: number;
        results?: { status: string; entryId: string }[];
      };
      if (message.type === "hello_ack")
        this.policy = { storageLimitBytes: message.policy.storageLimitBytes };
      if (typeof message.cursor === "number") this.cursor = Math.max(this.cursor, message.cursor);
      if (typeof message.targetCursor === "number")
        this.cursor = Math.max(this.cursor, message.targetCursor);
      if (
        this.measuring &&
        message.type === "commit_mutations_committed" &&
        message.results?.some((r) => r.status === "accepted")
      ) {
        this.metrics.commitAcknowledged(
          this.profile.plan?.workload === "watch-create" ||
            message.results.some((r) => r.status === "accepted" && this.noteIds.has(r.entryId)),
        );
      }
    },
    beforeRequest: (input) => {
      if (!this.measuring) return;
      this.httpRequests++;
      if (!isContentTransfer(input)) return;
      this.metrics.transferStarted(transferItems(input));
      if (input.method === "PUT" && input.body instanceof ArrayBuffer) {
        this.metrics.uploadStarted(input.body.byteLength);
        const attachment =
          this.profile.fixture === "mixed" && input.body.byteLength >= 8 * 1024 ** 2;
        return delay(
          this.profile.uploadDelayMs + (attachment ? this.profile.attachmentDelayMs : 0),
        );
      }
      this.downloadRequests++;
      return delay(this.profile.downloadDelayMs);
    },
    response: (input, status, bytes) => {
      if (!this.measuring || !isContentTransfer(input)) return;
      if (input.method !== "PUT") this.downloadedBytes += bytes.byteLength;
      if (
        status >= 200 &&
        status < 300 &&
        input.method === "PUT" &&
        this.profile.fixture === "mixed" &&
        input.body instanceof ArrayBuffer &&
        input.body.byteLength >= 8 * 1024 ** 2
      )
        this.metrics.attachmentUploadCompleted();
    },
  });

  private readonly scheduled?: {
    content: testing.SyncContentRuntime;
    budget: ReturnType<typeof testing.createAdaptiveBudget>;
  };

  private readonly pressure?: ScanPressure;
  private maxEventLoopDelayMs = 0;

  constructor(
    directory: string,
    baseUrl: string,
    remote: TestVault,
    key: Uint8Array,
    {
      localWork,
      measureHttp,
      memoryMiB,
    }: { localWork?: Scenario["localWork"]; measureHttp?: boolean; memoryMiB?: number },
    readonly store = createTestSyncStore(undefined, null),
  ) {
    const pressure = localWork ? new ScanPressure(localWork) : undefined;
    this.pressure = pressure;
    // Explicit injection also selects adaptive HTTP on revisions predating adaptiveProfile.
    if (measureHttp || pressure) {
      const budget = testing.createAdaptiveBudget(false, undefined, {}, {});
      const content = new testing.SyncContentRuntime({ byteBudget: budget });
      if (pressure) {
        budget.tuneLocal(localWork !== "disk", localWork !== "cpu");
        const hash = content.hashAndReturnBytes.bind(content);
        content.hashAndReturnBytes = (bytes) => pressure.run("cpu", () => hash(bytes));
      }
      this.scheduled = { budget, content };
    }
    this.vault = new FilesystemVault(directory);
    if (pressure) {
      const read = this.vault.readBytes.bind(this.vault);
      this.vault.readBytes = (path) => pressure.run("disk", () => read(path));
    }
    const error = (message: unknown) => {
      if (this.errors.length < 20) this.errors.push(String(message));
    };
    const requests: SyncRequestDeps = {
      getApiBaseUrl: () => baseUrl,
      ...deviceTokens(remote, () => this.localId),
      httpClient: {
        request: async (input) => {
          const shaped = this.measuring && isContentTransfer(input) ? this.bandwidth : undefined;
          if (input.method === "PUT" && input.body instanceof ArrayBuffer) {
            if (this.measuring) this.metrics.uploadDispatched();
            await shaped?.transfer(input.body.byteLength);
          }
          const response = await this.transport.httpClient.request(input);
          if (input.method !== "PUT" && response.arrayBuffer)
            await shaped?.transfer(response.arrayBuffer.byteLength);
          return response;
        },
      },
    };
    let protocol: "unknown" | "v2" | "v3" = "unknown";
    this.runtime = createRuntime({
      ...(this.scheduled
        ? { contentRuntime: this.scheduled.content }
        : {
            adaptiveProfile: "desktop" as const,
            maxBytesInFlight: memoryMiB === undefined ? undefined : memoryMiB * 1024 ** 2,
          }),
      readDeployment: async () => protocol,
      async confirmDeployment(_base, observed) {
        if (protocol !== "v3") protocol = observed;
        return protocol;
      },
      clientInfo: { type: "obsidian-plugin", version: "0.8.0" },
      vaultAdapter: this.vault,
      vaultConfigSource: { listFiles: () => Promise.resolve([]) },
      changeSource: {
        start: (context) => {
          this.changes = context;
        },
      },
      // Older comparison targets construct their own authorized HTTP client.
      ...requests,
      ...createSyncAccess(requests),
      createWebSocket: (url, protocols) => this.transport.createWebSocket(url, protocols),
      getRemoteVaultKey: () => key,
      getConfigDir: () => ".obsidian",
      ...benchmarkSelection,
      shouldDeferSyncWork: () => this.deferred,
      hasActiveRemoteVaultSession: () => true,
      isOffline: () => false,
      diagnostics: {
        record: (event) => {
          if (this.measuring && event.type === "file_sync_completed")
            this.completedFile(event.path);
        },
        recordError: error,
        clear() {},
        getSnapshot: () => ({ count: 0, text: "", records: [] }),
        subscribe: () => () => {},
      },
      onSyncError: (e) => {
        error(e);
        return Promise.resolve();
      },
      notifySyncConflict: () => error("Unexpected conflict"),
      notifyRollbackDetected: () => error("Unexpected rollback"),
      setSyncProgress() {},
      setSyncStatus() {},
      setStorageStatus() {},
    } satisfies SyncEngineDeps);
  }
  async initialize(remote: TestVault) {
    this.localId = await attachBenchmarkVault(this.runtime, this.store, remote.id);
  }
  async connect() {
    if (!(await this.runtime.startAutoSync()) || !this.policy)
      throw new Error(`Session setup failed: ${this.errors.join("; ")}`);
  }
  async queue(paths: string[], priorityEdits = 0) {
    if (priorityEdits) {
      // Hold back a few fixture notes and save them through the real event path
      // during transfer. Verification still expects the original full fixture.
      this.runtime.registerVaultEvents();
      const delayed = paths.slice(-priorityEdits);
      paths = paths.slice(0, -priorityEdits);
      for (const [i, path] of delayed.entries()) {
        this.edits.push({
          path,
          bytes: await this.vault.readBytes(path),
          after: triggerAt("spread", paths.length, i, priorityEdits),
        });
        await this.vault.remove(path);
      }
    }
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      this.maxEventLoopDelayMs = Math.max(this.maxEventLoopDelayMs, now - last - 10);
      last = now;
    };
    const timer = this.pressure ? setInterval(tick, 10) : undefined;
    if (this.pressure) {
      this.pressure.enabled = true;
      this.runtime.enableAdmissionMetrics();
    }
    this.scan.start();
    try {
      await this.runtime.reconcileOnce();
    } finally {
      this.scan.stop();
      if (this.pressure) {
        clearInterval(timer);
        tick();
        this.pressure.enabled = false;
      }
    }
    const entries = new Map((await listEntries(this.store)).map((e) => [e.path, e]));
    const dirty = await this.store.listDirtyEntries();
    if (dirty.length !== paths.length)
      throw new Error(`Pending count ${dirty.length} != ${paths.length}`);
    const mutations = new Map(dirty.map((m) => [m.entryId, m]));
    for (const [i, path] of paths.entries()) {
      const id = entries.get(path)?.entryId;
      const mutation = id ? mutations.get(id) : undefined;
      if (!mutation) throw new Error(`Missing mutation: ${path}`);
      if (path.endsWith(".md")) this.noteIds.add(mutation.entryId);
      await replaceDirtyEntry(this.store, { ...mutation, createdAt: i + 1 });
    }
  }
  async sync() {
    this.deferred = false;
    try {
      if (!(await this.runtime.syncNow())) throw new Error("syncNow did not complete successfully");
      if (this.saves.length) await Promise.all(this.saves);
      await drain(this.runtime);
      if (this.errors.length) throw new Error(this.errors.join("; "));
      if (this.runtime.hasInFlightSyncWork() || (await this.runtime.hasPendingMutations()))
        throw new Error("Sync did not drain");
      if ((await this.store.getCursor()) !== this.cursor)
        throw new Error("Cursor did not converge");
    } finally {
      this.deferred = true;
    }
  }
  // Reach a clean checkpoint before the user edits an already-synced vault.
  async prepareEdits(changes: Fixture, move: boolean) {
    await this.sync();
    const clean = await this.runtime.reconcileOnce();
    if (clean.filesQueuedForUpsert || clean.filesQueuedForDelete)
      throw new Error("Dirty edit baseline");
    this.scan = new SyncMetrics();
    this.runtime.registerVaultEvents();
    if (move) await this.vault.rename("source", "moved");
    else await applyChanges(changes, this.vault.directory);
  }

  private async resume(files: number) {
    // An interrupted session can commit an atomic install before emitting its
    // diagnostic. Observe successful creates directly for this empty vault.
    this.interruptAt = triggerAt("one-third", files);
    let resumedAt: number | undefined;
    this.vault.onCreated = (path) => {
      if (this.metrics.fileCompleted(path) && resumedAt !== undefined) {
        this.resumeToFirstFileMs = performance.now() - resumedAt;
        resumedAt = undefined;
      }
    };
    this.deferred = false;
    try {
      const finished = await this.runtime.syncNow();
      if (finished || !this.interruptedAt || this.completed >= files)
        throw new Error("Pull did not stop mid-transfer");
      await drain(this.runtime);
    } finally {
      this.deferred = true;
    }
    await this.connect();
    resumedAt = performance.now();
  }

  async measure(profile: Scenario, paths?: string[], files?: number) {
    this.profile = profile;
    this.bandwidth = profile.bandwidth ? new SharedBandwidth(profile.bandwidth) : undefined;
    const storeIO = (this.store as Partial<InitialStore>).io;
    const io = { ...this.vault.io, ...storeIO };
    let watchMs: number | undefined;
    const spec = recipe(profile);
    if (spec?.trigger === "first-note") {
      this.runtime.registerVaultEvents();
      this.foregroundNotes = new Map(
        recipesFor(profile.fixture).map((entry) => [entry.path, entry]),
      );
    }
    this.metrics.startTransfer(this.runtime);
    this.measuring = true;
    try {
      switch (spec?.measure[0]) {
        case "watch-create": {
          // A folder copy while the vault is open. Keep transfers deferred
          // until every create event has passed through the real watcher.
          this.runtime.registerVaultEvents();
          const start = performance.now();
          for (const path of paths!) await this.observe(path, "create");
          watchMs = performance.now() - start;
          break;
        }
        case "observe":
          await this.observe(paths![0], "modify");
          break;
        case "rename":
          for (const path of paths!) await this.observe(movedPath(path), "rename", path);
          break;
        case "scan": {
          const scan = await this.runtime.reconcileOnce();
          if (scan.filesQueuedForUpsert !== paths!.length || scan.filesQueuedForDelete)
            throw new Error("Offline changes missing");
          break;
        }
        case "interrupt":
          await this.resume(files!);
          break;
      }
      await this.sync();
    } finally {
      this.vault.onCreated = undefined;
      this.measuring = false;
      this.metrics.stop();
    }
    const after = { ...this.vault.io, ...storeIO };
    for (const key of Object.keys(io) as (keyof typeof io)[]) after[key] = after[key]! - io[key]!;
    const scan = this.scan.snapshot();
    return {
      ...this.metrics.snapshot(),
      ...after,
      watchMs,
      foregroundAt: this.foregroundAt,
      httpRequests: this.httpRequests,
      interruptedAt: this.interruptedAt,
      ...(this.interruptedAt
        ? { completionEvents: this.completed, resumeToFirstFileMs: this.resumeToFirstFileMs }
        : {}),
      ...(this.pressure ? { maxEventLoopDelayMs: this.maxEventLoopDelayMs } : {}),
      scanPeakRssBytes: scan.peakSampledRssBytes,
      scanPeakArrayBuffersBytes: scan.peakArrayBuffersBytes,
      scanRssIncreaseBytes: scan.sampledRssIncreaseBytes,
      scanMs: scan.totalMs,
      pageRequests: this.pageRequests,
      downloadRequests: this.downloadRequests,
      downloadedBytes: this.downloadedBytes,
    };
  }
  async close() {
    try {
      await this.runtime.dispose();
    } finally {
      this.transport.close();
      this.scheduled?.budget.dispose();
      await this.scheduled?.content.dispose();
      await this.store.close();
    }
  }
}
function delay(ms: number): Promise<void> | undefined {
  if (ms > 0) return new Promise((resolve) => setTimeout(resolve, ms));
}
