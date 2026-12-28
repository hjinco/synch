import { replayTrace } from "./bindings.js";
import { createSyncEngine, createTestSyncStore, WasmRuntime } from "../support";
import { SyncRealtimeClient, createRealtimeSession } from "../support/integration";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { SyncRuntime } from "@synch/sync-runtime";
import { scriptedEvents } from "../support/remote/realtime-session";
import { createDeferred } from "../support/clock/deferred";
import { testPlatform, testRuntimeDeps } from "../support/platform";

describe("SyncRuntime", () => {
  const runtimes: Pick<SyncRuntime, "dispose">[] = [];

  function createRuntime(deps = testRuntimeDeps()) {
    const runtime = new SyncRuntime(deps);
    runtimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const runtime of runtimes.splice(0)) await runtime.dispose();
  });

  it.each(["prototype method", "colliding event field"] as const)(
    "honors the session sync gate with a %s",
    async scenario => {
      const deps = testRuntimeDeps();
      class Session {
        getRemoteVaultKey = deps.session.getRemoteVaultKey;
        hasActiveRemoteVaultSession = () => true;
        #allowed = false;
        canSync() { return this.#allowed; }
        enable() { this.#allowed = true; }
      }
      const gate = new Session();
      const session = scenario === "prototype method" ? gate : { ...deps.session, canSync: () => gate.canSync() };
      const events = scenario === "colliding event field" ? { ...deps.events, canSync: () => true } : deps.events;
      const scan = vi.spyOn(deps.vault.vaultAdapter, "listFiles");
      const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
        createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
      );
      const runtime = createRuntime({ ...deps, session, events });
      await runtime.attachVault(createTestSyncStore(), "vault-1");
      await runtime.syncNow();
      expect(scan).not.toHaveBeenCalled();

      // Startup scans locally before checking the gate for a network session.
      await runtime.start();
      expect(scan).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();

      gate.enable();
      await runtime.start();
      expect(scan).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledOnce();
    },
  );

  it.each(["subscribe", "attach", "release"] as const)("preserves sync and disposal if trace %s fails", async failure => {
    const deps = testRuntimeDeps();
    const attachTrace = vi.fn(() => {
      if (failure === "attach") throw new Error("trace startup failed");
      return () => { throw new Error("trace close failed"); };
    });
    const runtime = createRuntime({
      ...deps,
      trace: {
        recording: true,
        attachTrace,
        capture: () => undefined,
        onRecordingChange() {
          if (failure === "subscribe") throw new Error("unavailable");
          return () => { throw new Error("unsubscribe failed"); };
        },
      },
    });
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
    );
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    await runtime.start();
    await runtime.syncNow();
    expect(open).toHaveBeenCalledOnce();
    expect(attachTrace).toHaveBeenCalledTimes(failure === "subscribe" ? 0 : 1);
    await runtime.dispose();
  });

  it("passes the correct page cursor even when history operations are detached", async () => {
    const runtime = createRuntime();
    const versions = vi.spyOn(WasmRuntime.prototype, "listEntryVersionsForPath").mockResolvedValue(null);
    const deleted = vi.spyOn(WasmRuntime.prototype, "listDeletedEntries").mockResolvedValue({
      entries: [], hasMore: false, nextBefore: null,
    });
    const listVersions = runtime.history.versions.list;
    const listDeleted = runtime.history.deleted.list;
    const version = { versionId: "v1", capturedAt: 123 };
    const deletion = { entryId: "id", deletedAt: 456 };
    expect(await listVersions("note.md", { before: version, limit: 25 })).toBeNull();
    await listDeleted({ before: deletion, limit: 10 });
    expect(versions).toHaveBeenCalledExactlyOnceWith("note.md", version, 25);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(deletion, 10);
    expect(runtime).not.toHaveProperty("engine");
    expect(runtime.history).not.toHaveProperty("free");
    expect(runtime.history).not.toHaveProperty("stopAutoSync");
  });

  it("keeps availability-only watches distinct from unsubscribing", () => {
    const runtime = createRuntime();
    const setWatch = vi.spyOn(WasmRuntime.prototype, "setPresenceWatch");
    const { watch } = runtime.presence;
    watch([]);
    watch(["id"]);
    watch(null);
    expect(setWatch.mock.calls).toEqual([[[]], [["id"]], [null]]);
    expect(runtime.presence).not.toHaveProperty("free");
    expect(runtime.presence).not.toHaveProperty("purgeDeletedEntries");
  });

  it("routes presence events to the supplied listener and resets it on disconnect", async () => {
    const events = scriptedEvents();
    const peer = createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] });
    vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue({
      transport: renew => events.bind(peer.transport(renew)),
    });
    const listener = {
      enabled: false,
      onAvailabilityChanged(enabled: boolean) { this.enabled = enabled; },
      onUpdated: vi.fn(),
      onCleared: vi.fn(),
      onReset: vi.fn(),
    };
    const runtime = createRuntime({ ...testRuntimeDeps(), presence: listener });
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    runtime.presence.watch(["id"]);
    await runtime.start();
    const position = { line: 0, ch: 1 };
    const update = {
      presenceId: "remote", entryId: "id", userId: "peer", displayName: "Peer",
      selection: { anchor: position, head: position },
    };
    events.callbacks.onPresenceAvailabilityChanged(true);
    expect(listener.enabled).toBe(true);
    events.callbacks.onPresenceUpdated(update);
    expect(listener.onUpdated).toHaveBeenCalledWith(update);
    events.callbacks.onPresenceCleared("remote");
    expect(listener.onCleared).toHaveBeenCalledWith("remote");
    events.callbacks.onClose({ code: 1006, reason: "connection closed" });
    expect(listener.enabled).toBe(false);
    expect(listener.onReset).toHaveBeenCalled();
  });

  it("distinguishes pausing automatic work from stopping all sessions", () => {
    const runtime = createRuntime();
    const stop = vi.spyOn(WasmRuntime.prototype, "stopAutoSync");
    runtime.pause();
    runtime.stop();
    expect(stop.mock.calls).toEqual([["auto-sync"], ["all-sessions"]]);
  });

  it("drains on disposal only when explicitly asked to flush", async () => {
    const dispose = vi.spyOn(WasmRuntime.prototype, "disposeSession");
    await createRuntime().dispose();
    await createRuntime().dispose({ drain: "skip" });
    await createRuntime().dispose({ drain: "flush" });
    expect(dispose.mock.calls).toEqual([[false], [false], [true]]);
  });

  it("reports the scan before opening a one-shot connection", async () => {
    const runtime = createSyncEngine(testPlatform());
    expect(runtime.recordedSession()).toBeUndefined();
    runtime.setRecording(true);
    runtimes.push(runtime);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
    );
    const report = vi.fn();
    const result = await runtime.syncOnce(report);
    expect(result.complete).toBe(true);
    expect(report).toHaveBeenCalledWith(result.scan);
    expect(report).toHaveBeenCalledBefore(open);
    const bytes = runtime.recordedSession();
    if (!bytes) throw new Error("missing recorded session");
    expect(replayTrace(bytes)).toBeGreaterThan(5);
    expect(new TextDecoder().decode(bytes)).not.toContain("vault-1");
    runtime.setRecording(false);
    expect(runtime.recordedSession()).toBeUndefined();
  });

  it("keeps the rule change callback alive across an asynchronous JS save", async () => {
    const platform = testRuntimeDeps();
    const scan = vi.spyOn(platform.vault.vaultAdapter, "listFiles");
    const runtime = createRuntime(platform);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    await runtime.rules.update(async ({ invalidate }) => {
      await Promise.resolve();
      invalidate();
      return "paused";
    });
    expect(scan).not.toHaveBeenCalled();
    await runtime.rules.update(async ({ invalidate }) => {
      await Promise.resolve();
      invalidate();
      return "changed";
    });
    expect(scan).toHaveBeenCalledOnce();
  });

  it("preserves a pending rule reconciliation when a queued save is unchanged", async () => {
    const deps = testRuntimeDeps();
    const scan = vi.spyOn(deps.vault.vaultAdapter, "listFiles");
    const runtime = createRuntime(deps);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const saving = createDeferred();
    const saved = createDeferred();
    const first = runtime.rules.update(async ({ invalidate }) => {
      invalidate();
      saving.resolve();
      await saved.promise;
      return "changed";
    });
    await saving.promise;
    const second = runtime.rules.update(async () => "unchanged");
    expect(scan).not.toHaveBeenCalled();
    saved.resolve();
    await Promise.all([first, second]);
    expect(scan).toHaveBeenCalledOnce();
  });

  it("reports a failed rule save without scanning and allows retry", async () => {
    const deps = testRuntimeDeps();
    const report = vi.fn();
    deps.events.onSyncError = report;
    const scan = vi.spyOn(deps.vault.vaultAdapter, "listFiles");
    const runtime = createRuntime(deps);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const failure = new Error("save failed");
    await runtime.rules.update(async ({ invalidate }) => {
      invalidate();
      throw failure;
    });
    expect(report).toHaveBeenCalledExactlyOnceWith(failure, "file_rule_update");
    expect(scan).not.toHaveBeenCalled();
    await runtime.rules.update(async ({ invalidate }) => {
      invalidate();
      return "changed";
    });
    expect(scan).toHaveBeenCalledOnce();
  });

  it("fires and cancels the JS periodic timer", async () => {
    vi.useFakeTimers();
    const platform = testRuntimeDeps();
    const scan = vi.spyOn(platform.vault.vaultAdapter, "listFiles");
    platform.session.getSyncIntervalMs = () => 180_000;
    const runtime = createRuntime(platform);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({ pages: Array.from({ length: 4 }, () => ({ cursor: 0, commits: [], hasMore: false })) }),
    );
    await runtime.start();
    expect(scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
    runtime.stop();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("rejects with the original exception thrown by the JS error reporter", async () => {
    const platform = testRuntimeDeps();
    const failure = new Error("reporting failed");
    vi.spyOn(platform.vault.vaultAdapter, "listFiles").mockRejectedValue(new Error("scan failed"));
    platform.events.onSyncError = () => { throw failure; };
    const runtime = createRuntime(platform);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    await expect(runtime.syncNow()).rejects.toBe(failure);
  });
});
