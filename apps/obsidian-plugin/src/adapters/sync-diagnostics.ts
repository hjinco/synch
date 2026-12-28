import Dexie from "dexie/dist/dexie.mjs";
import type { Plugin } from "obsidian";
import type { TraceSink, SyncRecording, TraceSource } from "@synch/sync-runtime/trace";
import type { SynchSyncLogs } from "../ui/contracts";
import { getOrCreateSecretScopeId } from "./secret-scope";
import { logAttachmentReads } from "./replacements/files";
import { identity, sessionId, startupFrame, type Startup } from "./trace/startup";
import { prepareExport, TraceReader } from "./trace/stream";
import { type LiveSession, TraceViewer } from "./trace/viewer";
import { type TraceWriter, unavailableWriter, writerFor } from "./trace/writer";

const preference = "synch.recordSync";

export class ObsidianSyncDiagnostics implements SyncRecording {
  private initialized = false;
  private active?: object;
  private writer?: TraceWriter;
  private live?: LiveSession;
  private viewer?: TraceViewer;
  private startupOnly = false;
  private opening?: Startup[];
  private failed = false;
  private clearing?: Promise<void>;
  private stopLoggingAttachments?: () => void;
  private unsubscribeClear?: () => void;
  private readonly changes = new Set<() => void>();
  private readonly switches = new Set<(enabled: boolean) => void>();

  constructor(private readonly plugin: Plugin) {}

  get recording() { return !!this.active; }

  initialize() {
    if (this.initialized) return;
    this.initialized = true;
    if (this.enabled()) this.start(true);
  }

  private enabled() {
    try { return this.plugin.app.loadLocalStorage(preference) === true; }
    catch { return false; }
  }

  private readonly preferenceChanged = (event: StorageEvent) => {
    if (event.key !== null && !event.key.includes(preference)) return;
    if (!this.enabled()) this.stop();
  };

  setRecording(enabled: boolean): boolean {
    if (enabled === this.recording) return true;
    this.initialized = true;
    if (!enabled) this.stop();
    try {
      // Obsidian can read a stored false as null. Persist only an explicit opt-in.
      const value = enabled ? true : null;
      this.plugin.app.saveLocalStorage(preference, value);
      if (this.plugin.app.loadLocalStorage(preference) !== value) throw new Error("Setting not saved");
    } catch {
      if (enabled) {
        try { this.plugin.app.saveLocalStorage(preference, null); } catch { /* Warn the user. */ }
      }
      return false;
    }
    if (enabled) this.start(false);
    return true;
  }

  private storage() {
    if (!this.writer) {
      try { this.writer = writerFor(this.plugin); }
      catch { this.writer = unavailableWriter(); }
    }
    return this.writer;
  }

  private start(opening: boolean) {
    const writer = this.storage();
    writer.checkClear();
    this.active = {};
    this.failed = false;
    window.addEventListener?.("storage", this.preferenceChanged);
    this.unsubscribeClear = writer.onExternalClear(reason => {
      this.stop();
      // Clear and opt-out events can arrive from another window in either order.
      if (!this.enabled()) return;
      this.start(false);
      // If the initial fence was uncertain, report the current engine state
      // with a new identity. Never copy bytes from the invalidated recording.
      if (reason === "missing-marker" && this.startupOnly) this.startup(["engine-failed"]);
    });
    if (opening) this.opening = ["opening"];
    else this.startup(["recording-resumed"]);
    const adapter = this.plugin.app.vault?.adapter;
    if (adapter) this.stopLoggingAttachments = logAttachmentReads(adapter, this);
    this.changed(true);
  }

  private stop() {
    if (!this.active) return;
    this.active = undefined;
    window.removeEventListener?.("storage", this.preferenceChanged);
    this.unsubscribeClear?.();
    this.unsubscribeClear = undefined;
    this.opening = undefined;
    this.stopLoggingAttachments?.();
    this.stopLoggingAttachments = undefined;
    this.changed(false);
    this.live?.reader.stop();
    this.live = undefined;
    this.viewer?.watch();
  }

  private changed(enabled: boolean) {
    for (const change of this.switches) {
      try { change(enabled); } catch { this.failed = true; }
    }
    this.notify();
  }

  engineReady(ready: boolean) {
    this.startupOnly = !ready;
    if (!this.opening) return;
    this.startup([...this.opening, ready ? "ready" : "engine-failed"]);
    this.opening = undefined;
  }

  captureRecoveryFailure() {
    const active = this.active;
    if (!active) return;
    return () => {
      if (this.active === active) this.startup(["recovering", "recovery-failed"]);
    };
  }

  private startup(events: Startup[]) {
    if (!this.active) return;
    try {
      const lease = this.storage().acquire();
      try { lease.append(startupFrame(this.plugin, events)); }
      finally { lease.close(); }
    } catch { this.failure(); }
  }

  attachTrace(source: TraceSource) {
    if (!this.active) return () => {};
    try {
      this.engineReady(true);
      const { session, version, mobile } = identity(this.plugin);
      const id = sessionId(session);
      const stream = source.openTrace(session, version, mobile);
      if (!stream) throw new Error("No active recorder");
      const reader = new TraceReader(stream, this.storage());
      this.live = { id, reader };
      this.viewer?.watch();
      return () => {
        reader.stop();
        if (this.live?.reader === reader) {
          this.live = undefined;
          this.viewer?.watch();
        }
      };
    } catch {
      this.failure();
      return () => {};
    }
  }

  // A callback belongs to both the opt-in interval and the store it read.
  // No raw exception, revision, size, timestamp or plugin object is exported.
  capture(): TraceSink | undefined {
    const active = this.active;
    if (!active) return;
    const trace = this.observer();
    return {
      snapshot: event => {
        if (active !== this.active || !trace) return;
        try { trace.snapshot(event); } catch { this.failure(); }
      },
      issue: (phase, classification) => {
        if (active !== this.active) return;
        try {
          if (trace) trace.issue(phase, classification);
          else if (phase === "store_initialization") this.startup(["store-failed"]);
        } catch { this.failure(); }
      },
    };
  }

  private observer() {
    try { return this.live?.reader.capture(); }
    catch { this.failure(); return undefined; }
  }

  private failure() {
    if (this.failed) return;
    this.failed = true;
    this.notify();
  }

  loadHistory() {
    if (!this.viewer) {
      this.storage().checkClear();
      this.viewer = new TraceViewer(this.storage(), this.startupOnly, () => this.live, () => this.notify());
      if (this.changes.size) this.viewer.watch();
    }
    return this.viewer.load();
  }

  getSnapshot(): SynchSyncLogs {
    const view = this.viewer?.snapshot() ?? { records: [] };
    return { ...view, degraded: this.failed || view.degraded, startupOnly: this.startupOnly };
  }

  prepareExport() {
    this.live?.reader.seal();
    return prepareExport(this.storage(), this.startupOnly);
  }

  clear() {
    if (this.clearing) return this.clearing;
    const enabled = this.recording;
    this.stop();
    const cleared = this.storage().clear();
    // Keep earlier releases' data private and readable on rollback until
    // the user explicitly confirms removal. Never read or migrate it.
    const legacy = async () => {
      await Dexie.delete(`synch:diagnostics:${getOrCreateSecretScopeId(this.plugin)}`);
    };
    if (enabled && this.enabled()) this.start(false);
    return this.clearing = Promise.allSettled([cleared, legacy()]).then(results => {
      this.clearing = undefined;
      if (results.some(result => result.status === "rejected")) throw new Error("Trace deletion failed");
    });
  }

  onRecordingChange(change: (enabled: boolean) => void) {
    this.switches.add(change);
    return () => this.switches.delete(change);
  }

  subscribe(listener: () => void) {
    this.changes.add(listener);
    this.viewer?.watch();
    return () => {
      this.changes.delete(listener);
      if (!this.changes.size) {
        this.viewer?.close();
        this.viewer = undefined;
      }
    };
  }

  private notify() {
    for (const change of this.changes) {
      try { change(); } catch { /* A failed viewer must never interrupt a sync. */ }
    }
  }

  async close(stopped?: Promise<void>) {
    this.viewer?.close();
    this.viewer = undefined;
    this.changes.clear();
    this.stop();
    this.switches.clear();
    await stopped;
  }
}
