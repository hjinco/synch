/** @jest-environment jsdom */
import Dexie from "dexie/dist/dexie.mjs";
import { describe, expect, it, vi } from "bun:test";
import { Platform } from "obsidian";
import { initializeSyncRuntime } from "@synch/sync-runtime";
import { traceEvents, traceRange } from "@synch/sync-runtime/trace";
import { createTestPlugin } from "../test-support/test-plugin";
import { traceFrames } from "./__tests__/trace-frames";
import { getLanguage, setLanguage } from "../test-stubs/obsidian";
import { ObsidianSyncDiagnostics } from "./sync-diagnostics";
import { getOrCreateSecretScopeId } from "./secret-scope";
import { TraceDatabase } from "./trace/database";
import { readStartup, startupFrame } from "./trace/startup";
import { writerFor } from "./trace/writer";
import { Timeline } from "./trace/view";

function optedIn() {
  const plugin = createTestPlugin();
  plugin.app.saveLocalStorage("synch.recordSync", true);
  return plugin;
}

function events(logs: ObsidianSyncDiagnostics) {
  return logs.getSnapshot().records.map(row => row.event);
}

describe("opt-in sync traces", () => {
  it("does no background work with missing, malformed or inaccessible preferences", async () => {
    const plugin = createTestPlugin();
    const open = vi.spyOn(IDBFactory.prototype, "open");
    const random = vi.spyOn(crypto, "getRandomValues");
    try {
      for (const pref of [null, "true", 1, false, true]) {
        plugin.app.saveLocalStorage("synch.recordSync", pref);
        const diagnostics = new ObsidianSyncDiagnostics(plugin);
        if (pref === true) vi.spyOn(plugin.app, "loadLocalStorage").mockImplementationOnce(() => { throw new Error(); });
        diagnostics.initialize();
        diagnostics.engineReady(false);
        expect(diagnostics.capture()).toBeUndefined();
        diagnostics.capture()?.issue("store_initialization", "unexpected");
        expect(diagnostics.getSnapshot().records).toHaveLength(0);
        await diagnostics.close();
      }
      expect(open).not.toHaveBeenCalled();
      expect(random).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      random.mockRestore();
    }
  });

  it("rolls back an enable if verification fails after the write", () => {
    const plugin = createTestPlugin();
    const logs = new ObsidianSyncDiagnostics(plugin);
    const read = vi.spyOn(plugin.app, "loadLocalStorage").mockImplementationOnce(() => { throw new Error("unavailable"); });
    expect(logs.setRecording(true)).toBe(false);
    read.mockRestore();
    expect(plugin.app.loadLocalStorage("synch.recordSync")).toBeNull();
    expect(logs.recording).toBe(false);
  });

  it("scopes opt-in to one vault, stops immediately even on write failure and loads history only on demand", async () => {
    const plugin = createTestPlugin();
    const logs = new ObsidianSyncDiagnostics(plugin);
    const other = new ObsidianSyncDiagnostics(createTestPlugin());
    const read = vi.spyOn(TraceDatabase.prototype, "read");
    expect(logs.setRecording(true)).toBe(true);
    await logs.close();
    const reloaded = new ObsidianSyncDiagnostics(plugin);
    reloaded.initialize();
    reloaded.engineReady(true);
    other.initialize();
    expect(reloaded.recording).toBe(true);
    expect(other.recording).toBe(false);
    expect(read).not.toHaveBeenCalled();
    const save = vi.spyOn(plugin.app, "saveLocalStorage").mockImplementation(() => { throw new Error("denied"); });
    try {
      expect(reloaded.setRecording(false)).toBe(false);
      expect(reloaded.capture()).toBeUndefined();
      expect(reloaded.setRecording(true)).toBe(false);
      expect(reloaded.recording).toBe(false);
      await reloaded.loadHistory();
      expect(events(reloaded)).toContain("Sync engine ready");
      expect(events(reloaded)).toContain("Recording enabled");
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      save.mockRestore();
      read.mockRestore();
      await reloaded.close();
      await other.close();
    }
  });

  it("rejects callbacks from before stop and from before clear while preserving a fresh active interval", async () => {
    initializeSyncRuntime();
    const logs = new ObsidianSyncDiagnostics(createTestPlugin());
    const clearing = logs.clear();
    logs.setRecording(true);
    await clearing;
    const first = logs.capture()!;
    const recovery = logs.captureRecoveryFailure()!;
    logs.setRecording(false);
    logs.setRecording(true);
    first.issue("store_initialization", "unexpected");
    recovery();
    await logs.loadHistory();
    expect(events(logs)).not.toContain("Could not open the local sync store");
    expect(events(logs)).not.toContain("Could not recover local files");
    const before = logs.capture()!;
    before.issue("store_initialization", "unexpected");
    const file = await logs.prepareExport();
    const next = logs.clear();
    expect(file.current()).toBe(false);
    before.issue("store_initialization", "unexpected");
    logs.captureRecoveryFailure()?.();
    await next;
    expect(logs.recording).toBe(true);
    const fresh = await logs.prepareExport();
    const stages = traceFrames(fresh.bytes).flatMap(({ bytes }) => readStartup(bytes)!.rows);
    expect(stages.map(r => r.event.host.startup)).toEqual(["recording-resumed", "recovering", "recovery-failed"]);
    expect(events(logs)).not.toContain("Could not open the local sync store");
    await logs.close();
  });

  it("isolates existing logs on upgrade and rollback, with explicit cleanup even while off", async () => {
    const plugin = createTestPlugin();
    const name = `synch:diagnostics:${getOrCreateSecretScopeId(plugin)}`;
    const old = new Dexie(name);
    old.version(1).stores({ records: "++" });
    await old.table("records").add({ path: "private.md" });
    old.close();
    const logs = new ObsidianSyncDiagnostics(plugin);
    logs.initialize();
    await logs.loadHistory();
    expect(logs.getSnapshot().records).toHaveLength(0);
    expect(logs.recording).toBe(false);
    logs.setRecording(true);
    logs.setRecording(false);
    expect(new TextDecoder().decode((await logs.prepareExport()).bytes)).not.toContain("private.md");
    await old.open();
    expect(await old.table("records").toArray()).toEqual([{ path: "private.md" }]);
    old.close();
    await logs.clear();
    expect(await Dexie.exists(name)).toBe(false);
    expect(logs.recording).toBe(false);
    expect(logs.getSnapshot().records).toHaveLength(0);
    await logs.close();
  });

  it("keeps an alias-only memory export after storage fails and retries deletion", async () => {
    initializeSyncRuntime();
    const plugin = optedIn();
    const open = vi.spyOn(IDBFactory.prototype, "open").mockImplementation(() => { throw new Error("quota"); });
    const logs = new ObsidianSyncDiagnostics(plugin);
    try {
      logs.initialize();
      logs.engineReady(true);
      logs.capture()?.issue("store_initialization", "unexpected");
      await writerFor(plugin).idle();
      await logs.loadHistory();
      expect(logs.getSnapshot().degraded).toBe(true);
      expect(events(logs)).toContain("Could not open the local sync store");
      expect(JSON.stringify(logs.getSnapshot().records)).not.toContain("private");
      const report = await logs.prepareExport();
      expect(traceFrames(report.bytes).map(frame => frame.durable)).toEqual([false, false]);
      expect(new TextDecoder().decode(report.bytes)).not.toContain("private");
      await expect(logs.clear()).rejects.toThrow("deletion");
    } finally { open.mockRestore(); }
    await logs.clear();
    expect(logs.recording).toBe(true);
    expect(events(logs)).not.toContain("Could not open the local sync store");
    await logs.close();
  });

  it("reports a current startup failure even if the last clear could not publish its marker", async () => {
    const plugin = optedIn();
    const db = new TraceDatabase(getOrCreateSecretScopeId(plugin));
    await db.clear();
    db.close();
    const logs = new ObsidianSyncDiagnostics(plugin);
    try {
      logs.initialize();
      logs.engineReady(false);
      await writerFor(plugin).idle();
      await logs.loadHistory();
      const stages = traceFrames((await logs.prepareExport()).bytes)
        .flatMap(({ bytes }) => readStartup(bytes)!.rows.map(row => row.event.host.startup));
      expect(stages).toEqual(["recording-resumed", "engine-failed"]);
      expect(logs.getSnapshot().degraded).toBe(true);
    } finally {
      await logs.close();
    }
  });

  it("shows a pending startup failure and exports while the history read never resolves", async () => {
    const plugin = optedIn();
    const blocked = Promise.withResolvers<never>();
    const read = vi.spyOn(TraceDatabase.prototype, "read").mockImplementation(() => blocked.promise);
    const write = vi.spyOn(TraceDatabase.prototype, "append").mockImplementation(() => blocked.promise);
    const logs = new ObsidianSyncDiagnostics(plugin);
    try {
      logs.initialize();
      logs.engineReady(false);
      await logs.loadHistory();
      expect(logs.getSnapshot().degraded).toBe(true);
      expect(events(logs)).toContain("Sync engine failed to start");
      const report = await logs.prepareExport();
      expect(traceFrames(report.bytes).map(frame => frame.durable)).toEqual([false]);
      expect(report.memoryOnly).toBe(true);
      expect(await report.mayShare()).toBe(true);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      blocked.reject(new Error("halted"));
      read.mockRestore();
      write.mockRestore();
      await logs.close();
    }
  });

  it("rechecks durable previews even if publication of the clear marker silently fails", async () => {
    initializeSyncRuntime();
    const plugin = createTestPlugin();
    const first = new ObsidianSyncDiagnostics(plugin);
    first.setRecording(true);
    first.setRecording(false);
    await writerFor(plugin).idle();
    const preview = await first.prepareExport();
    expect(preview.memoryOnly).toBe(false);
    expect(await preview.mayShare()).toBe(true);
    const second = createTestPlugin();
    second.app.loadLocalStorage = plugin.app.loadLocalStorage;
    second.app.saveLocalStorage = () => {};
    const other = new ObsidianSyncDiagnostics(second);
    await expect(other.clear()).rejects.toThrow("deletion");
    expect(await preview.mayShare()).toBe(false);
    expect(preview.current()).toBe(false);
    await first.close();
    await other.close();
  });

  it("invalidates a stopped viewer’s preview after another app clears the same vault", async () => {
    initializeSyncRuntime();
    const plugin = createTestPlugin();
    const second = createTestPlugin();
    second.app.saveLocalStorage = plugin.app.saveLocalStorage;
    second.app.loadLocalStorage = plugin.app.loadLocalStorage;
    const first = new ObsidianSyncDiagnostics(plugin);
    const other = new ObsidianSyncDiagnostics(second);
    first.setRecording(true);
    first.setRecording(false);
    await first.loadHistory();
    const preview = await first.prepareExport();
    await other.clear();
    expect(preview.current()).toBe(false);
    expect(first.getSnapshot().records).toHaveLength(0);
    expect(first.recording).toBe(false);
    await first.close();
    await other.close();
  });

  it.each([true, false])("does not adopt a newer database generation for pending bytes (clear marker published %s)", async published => {
    const plugin = createTestPlugin();
    const second = createTestPlugin();
    second.app.loadLocalStorage = plugin.app.loadLocalStorage;
    second.app.saveLocalStorage = published ? plugin.app.saveLocalStorage : () => {};
    const first = new ObsidianSyncDiagnostics(plugin);
    const other = new ObsidianSyncDiagnostics(second);
    const paused = Promise.withResolvers<void>();
    const generation = TraceDatabase.prototype.generation;
    const read = vi.spyOn(TraceDatabase.prototype, "generation").mockImplementationOnce(async function (this: TraceDatabase) {
      await paused.promise;
      return generation.call(this);
    });
    try {
      first.setRecording(true);
      first.setRecording(false);
      expect(read).toHaveBeenCalledOnce();
      if (published) await other.clear();
      else await expect(other.clear()).rejects.toThrow("deletion");
      paused.resolve();
      await writerFor(plugin).idle();
      expect(await writerFor(second).snapshot()).toEqual([]);
    } finally {
      paused.resolve();
      read.mockRestore();
      await first.close();
      await other.close();
    }
  });

  it.each(["stop", "stop and clear"] as const)("respects another window's %s without re-enabling recording", async action => {
    const plugin = createTestPlugin();
    const first = new ObsidianSyncDiagnostics(plugin);
    first.setRecording(true);
    const second = createTestPlugin();
    second.app.loadLocalStorage = plugin.app.loadLocalStorage;
    second.app.saveLocalStorage = plugin.app.saveLocalStorage;
    const other = new ObsidianSyncDiagnostics(second);
    other.initialize();
    const changed = vi.fn();
    first.onRecordingChange(changed);
    try {
      expect(other.recording).toBe(true);
      expect(other.setRecording(false)).toBe(true);
      expect(plugin.app.loadLocalStorage("synch.recordSync")).toBeNull();
      if (action === "stop") {
        window.dispatchEvent(new window.StorageEvent("storage", { key: "vault:synch.recordSync", oldValue: "true", newValue: null }));
      } else {
        await other.clear();
        writerFor(plugin).checkClear();
      }
      expect(first.recording).toBe(false);
      expect(changed.mock.calls).toEqual([[false]]);
      expect(first.capture()).toBeUndefined();
      await writerFor(plugin).idle();
      if (action === "stop and clear") expect(await writerFor(plugin).snapshot()).toEqual([]);
    } finally {
      await first.close();
      await other.close();
    }
  });

  it("detaches callbacks synchronously even if disposal has stalled during a reload", async () => {
    const plugin = optedIn();
    const logs = new ObsidianSyncDiagnostics(plugin);
    logs.initialize();
    logs.engineReady(true);
    const observer = logs.capture()!;
    const disposing = Promise.withResolvers<void>();
    const done = logs.close(disposing.promise);
    expect(logs.capture()).toBeUndefined();
    const next = new ObsidianSyncDiagnostics(plugin);
    next.initialize();
    next.engineReady(true);
    observer.issue("store_initialization", "unexpected");
    await next.loadHistory();
    expect(events(next)).not.toContain("Could not open the local sync store");
    disposing.resolve();
    await done;
    await next.close();
  });

  it("cannot restore deleted rows while a delayed view is opening", async () => {
    const plugin = optedIn();
    const logs = new ObsidianSyncDiagnostics(plugin);
    logs.initialize();
    logs.engineReady(true);
    await writerFor(plugin).idle();
    const pending = Promise.withResolvers<void>();
    const snapshot = writerFor(plugin).snapshot.bind(writerFor(plugin));
    const read = vi.spyOn(writerFor(plugin), "snapshot").mockImplementationOnce(async () => {
      const old = await snapshot();
      await pending.promise;
      return old;
    });
    const load = logs.loadHistory();
    logs.setRecording(false);
    await logs.clear();
    pending.resolve();
    await load;
    expect(logs.getSnapshot().records).toHaveLength(0);
    read.mockRestore();
    await logs.close();
  });

  it.each([false, true])("records startup failures without Wasm on mobile=%s and verifies both decoders", async mobile => {
    const plugin = optedIn();
    plugin.manifest.version = "0.8.8-private";
    const logs = new ObsidianSyncDiagnostics(plugin);
    const wasMobile = Platform.isMobile;
    try {
      Platform.isMobile = mobile;
      logs.initialize();
      logs.engineReady(false);
      await logs.loadHistory();
      expect(logs.getSnapshot().startupOnly).toBe(true);
      expect(events(logs)).toContain("Sync engine failed to start");
      const report = await logs.prepareExport();
      expect(report.startupOnly).toBe(true);
      const [{ bytes: frame }] = traceFrames(report.bytes);
      const decoded = readStartup(frame)!;
      expect(frame[36]).toBe(Number(mobile));
      expect(frame[32]).toBe(8);
      expect(decoded.rows.map(row => row.event.host.startup)).toEqual(["opening", "engine-failed"]);
      expect(new TextDecoder().decode(report.bytes)).not.toContain("private");
      initializeSyncRuntime();
      expect(traceRange(frame)).toEqual({
        session: decoded.session, after: "0", end: "2", closed: true,
      });
      expect(traceEvents(frame, 512)).toEqual(decoded.rows);
      const bad = frame.slice();
      bad[bad.length - 1] = 9;
      expect(readStartup(bad)).toBeUndefined();
      expect(() => traceRange(bad)).toThrow();
    } finally {
      Platform.isMobile = wasMobile;
      await logs.close();
    }
  });

  it.each(["en", "ko-KR", "de-DE", "ja-JP", "zh-CN", "zh-TW", "uk-UA", "ru-RU"])("keeps event names and outcomes in English for %s", language => {
    const previous = getLanguage();
    try {
      setLanguage(language);
      const timeline = new Timeline();
      timeline.append("session", [
        { sequence: "1", event: { host: { startup: "opening" } } },
        { sequence: "3", event: { host: { evidence: { detail: { push: { response: "unobserved" } } } } } },
        { sequence: "4", event: { host: { evidence: { detail: { issue: { area: "store", reason: "offline" } } } } } },
      ], true);
      expect(timeline.records.map(row => row.event)).toEqual([
        "Starting the sync engine", "Missing events", "push.response", "issue",
      ]);
      expect(timeline.records[2].context).toBe("unobserved");
      expect(timeline.records[3].context).toBe("store offline");
    } finally {
      setLanguage(previous);
    }
  });

  it("does not hide a missing tail behind a surviving close frame with zero events", () => {
    const history = new Timeline();
    history.append("test", [{ sequence: "1", event: "stop" }]);
    history.append("test", [], true, 123n);
    expect(history.records.at(-1)).toMatchObject({ event: "Missing events", position: "#2–#123" });
    expect(history.through("test")).toBe(123n);
    expect(history.append("test", [{ sequence: "124", event: "stop" }])).toBe(false);
    history.append("empty", [], true, 0n);
    expect(history.records.at(-1)?.event).toBe("Checkpoint only");
    expect(history.partial).toBe(true);
  });

  it("forgets the oldest session only after exceeding the timeline limit", () => {
    const history = new Timeline();
    const rows = [{ sequence: "1", event: "stop" }];
    for (let i = 0; i < 512; i++) history.append(String(i), rows);
    expect(history.through("0")).toBe(1n);
    history.append("512", rows);
    expect(history.through("0")).toBe(0n);
    expect(history.through("1")).toBe(1n);
    expect(history.through("512")).toBe(1n);
  });

  it("reports retained ranges, evictions and gaps without duplicating an open session's live tail", () => {
    const history = new Timeline();
    const evidence = { host: { evidence: { file: 4, path: 2, detail: { push: { response: "unobserved" } } } } };
    const rows = [{ sequence: "8", event: evidence }];
    history.append("session", rows);
    history.append("session", rows, true);
    history.append("session", rows, true);
    expect(history.records).toHaveLength(2);
    expect(history.records[0].position).toBe("#1–#7");
    expect(history.records[1]).toMatchObject({
      position: "#8", event: "push.response", context: "F4 P2 unobserved",
      details: { session: "session", event: evidence },
    });
    const frame = startupFrame(createTestPlugin(), ["ready"]);
    expect(history.read(frame, false)).toBe(true);
    history.append("other", Array.from({ length: 600 }, (_, i) => ({ sequence: String(i + 1), event: "stop" })));
    expect(history.partial).toBe(true);
    expect(history.records).toHaveLength(512);
  });
});
