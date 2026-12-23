import { describe, expect, it, vi } from "bun:test";
import { createTestPlugin } from "../test-support/test-plugin";
import { ObsidianSyncDiagnostics } from "./sync-diagnostics";
import { checkCopy, digest } from "./replacements/files";

describe("persistent sync diagnostics", () => {
  it("keeps successful ctime rechecks across restarts and omits storage probes", async () => {
    const plugin = createTestPlugin();
    const storage = plugin.app.vault.adapter;
    await storage.write("photo.bin", "private");
    const stat = storage.stat.bind(storage);
    let clock = 10;
    vi.spyOn(storage, "stat").mockImplementation(async (path) => {
      const current = await stat(path);
      return current?.type === "file" ? { ...current, ctime: clock++ } : current;
    });
    const logs = new ObsidianSyncDiagnostics(plugin);
    await logs.initialize();
    const hash = await digest(storage, "photo.bin");
    await checkCopy(storage);
    await logs.close();

    const reopened = new ObsidianSyncDiagnostics(plugin);
    try {
      await reopened.initialize();
      const text = reopened.getSnapshot().text;
      expect(text.match(/file_snapshot_reverified/g)).toHaveLength(1);
      expect(text).toContain(
        'INFO file_snapshot_reverified path="photo.bin" stage="attachment" expectedCtime=10 actualCtime=11 hashMatched=true',
      );
      expect(text).not.toContain("private");
      expect(text).not.toContain(hash!);
    } finally {
      await reopened.close();
    }
  });

  it("persists formatted records in order alongside JS events", async () => {
    const plugin = createTestPlugin();
    const logs = new ObsidianSyncDiagnostics(plugin);
    await logs.initialize();
    const listener = vi.fn();
    logs.subscribe(listener);
    logs.recordFormatted({
      level: "info",
      event: "file_sync_completed",
      details: { path: "노트.md", revision: 3 },
    });
    logs.record({ type: "sync_completed", source: "manual" });
    expect(listener).toHaveBeenCalledTimes(2);
    await logs.close();
    const reopened = new ObsidianSyncDiagnostics(plugin);
    try {
      await reopened.initialize();
      const text = reopened.getSnapshot().text;
      expect(text).toContain('path="노트.md" revision=3');
      expect(text.match(/session_started|file_sync_completed|sync_completed/g)).toEqual([
        "session_started",
        "file_sync_completed",
        "sync_completed",
        "session_started",
      ]);
    } finally {
      await reopened.close();
    }
  });

  it("restores committed records before orderly shutdown and clears pending and saved records", async () => {
    const plugin = createTestPlugin();
    plugin.manifest.version = "test";
    const first = new ObsidianSyncDiagnostics(plugin);
    await first.initialize();
    for (let i = 0; i < 1004; i++) {
      first.record({ type: "local_file_queued", operation: "modify", path: `note-${i}.md` });
    }
    await first.flush();
    const second = new ObsidianSyncDiagnostics(plugin);
    await second.initialize();
    expect(second.getSnapshot().count).toBe(1000);
    expect(second.getSnapshot().text).not.toContain('"note-4.md"');
    expect(second.getSnapshot().text).toContain('"note-5.md"');
    expect(second.getSnapshot().text).toContain('"note-1003.md"');
    expect(second.getSnapshot().text.split("\n").at(-1)).toContain("session_started");
    second.record({ type: "sync_completed", source: "manual" });
    await second.clear();
    await Promise.all([first.close(), second.close()]);
    const third = new ObsidianSyncDiagnostics(plugin);
    await third.initialize();
    expect(third.getSnapshot().count).toBe(1);
    await third.close();
  });

  it("orders a clear and a shutdown behind an in-flight history read", async () => {
    const plugin = createTestPlugin();
    const previous = new ObsidianSyncDiagnostics(plugin);
    await previous.initialize();
    previous.record({ type: "local_file_queued", operation: "modify", path: "previous.md" });
    await previous.close();

    const logs = new ObsidianSyncDiagnostics(plugin);
    const restoring = logs.initialize();
    logs.record({ type: "local_file_queued", operation: "modify", path: "before-clear.md" });
    const clearing = logs.clear();
    logs.record({ type: "local_file_queued", operation: "modify", path: "after-clear.md" });
    await Promise.all([restoring, clearing, logs.close()]);
    expect(logs.getSnapshot().count).toBe(1);
    expect(logs.getSnapshot().text).toContain("after-clear.md");

    const reopened = new ObsidianSyncDiagnostics(plugin);
    await reopened.initialize();
    expect(reopened.getSnapshot().count).toBe(2);
    expect(reopened.getSnapshot().text).toContain("after-clear.md");
    await reopened.close();
  });

  it("restores the previous instance's final records across a plugin reload", async () => {
    const plugin = createTestPlugin();
    const previous = new ObsidianSyncDiagnostics(plugin);
    const restoring = previous.initialize();
    previous.record({ type: "sync_started", source: "manual" });
    const syncStopped = Promise.withResolvers<void>();
    const closing = previous.close(syncStopped.promise);

    vi.resetModules();
    const { ObsidianSyncDiagnostics: ReloadedDiagnostics } = await import("./sync-diagnostics");
    const nextPlugin = Object.assign(createTestPlugin(), { app: plugin.app });
    const reloaded = new ReloadedDiagnostics(nextPlugin);
    const loading = reloaded.initialize();
    reloaded.record({ type: "sync_started", source: "startup" });
    previous.record({ type: "sync_completed", source: "manual" });
    syncStopped.resolve();

    await Promise.all([restoring, closing, loading]);
    expect(reloaded.getSnapshot().count).toBe(5);
    const text = reloaded.getSnapshot().text;
    expect(text.match(/session_started|sync_started|sync_completed/g)).toEqual([
      "session_started",
      "sync_started",
      "sync_completed",
      "session_started",
      "sync_started",
    ]);
    await reloaded.close();
  });

  it("clears in-memory records when opening the diagnostics database fails", async () => {
    const plugin = createTestPlugin();
    const open = vi.spyOn(IDBFactory.prototype, "open").mockImplementation(() => {
      throw new DOMException("Device database unavailable", "InvalidStateError");
    });
    const logs = new ObsidianSyncDiagnostics(plugin);
    try {
      const restoring = logs.initialize();
      logs.record({ type: "sync_started", source: "manual" });
      const clearing = logs.clear();
      logs.record({ type: "sync_completed", source: "manual" });
      await Promise.all([restoring, clearing]);
      expect(open).toHaveBeenCalled();
      expect(logs.getSnapshot().count).toBe(1);
      expect(logs.getSnapshot().text).toContain("sync_completed");
      await logs.clear();
      expect(logs.getSnapshot().count).toBe(0);
    } finally {
      open.mockRestore();
      await logs.close();
    }
  });

  it("keeps logs on delete failure and preserves new entries during retry", async () => {
    const plugin = createTestPlugin();
    plugin.manifest.version = "test";
    const logs = new ObsidianSyncDiagnostics(plugin);
    await logs.initialize();
    const failure = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementationOnce(() => {
      throw new Error("disk unavailable");
    });
    try {
      await expect(logs.clear()).rejects.toThrow();
      expect(logs.getSnapshot().text).toContain("session_started");
    } finally {
      failure.mockRestore();
    }
    const retry = logs.clear();
    logs.record({ type: "sync_completed", source: "manual" });
    await retry;
    expect(logs.getSnapshot().count).toBe(1);
    expect(logs.getSnapshot().text).toContain("sync_completed");
    await logs.close();
    const reopened = new ObsidianSyncDiagnostics(plugin);
    await reopened.initialize();
    expect(reopened.getSnapshot().count).toBe(2);
    expect(reopened.getSnapshot().text).toContain("sync_completed");
    await reopened.close();
  });

  it("keeps recording in memory when device storage is unavailable", async () => {
    const plugin = createTestPlugin();
    plugin.manifest.version = "test";
    vi.spyOn(plugin.app, "loadLocalStorage").mockImplementation(() => {
      throw new Error("Unavailable");
    });
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    await diagnostics.initialize();
    diagnostics.record({ type: "sync_completed", source: "manual" });
    await diagnostics.flush();
    expect(diagnostics.getSnapshot().text).toContain("sync_completed");
    await diagnostics.close();
  });
});
