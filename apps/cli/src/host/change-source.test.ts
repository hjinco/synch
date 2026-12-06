import { DEFAULT_SYNC_FILE_RULES, type SyncFileRules } from "@synch/sync-runtime/rules";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangedFile, SyncChangeSourceContext } from "@synch/sync-runtime";
import { NodeFsChangeSource } from "./change-source";
import { NodeSyncVaultAdapter, VAULT_TMP_FILE_MARKER } from "./vault-adapter";

let vaultPath: string;
let source: NodeFsChangeSource;

const rules: SyncFileRules = { ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [] };

function createContext() {
  const recordUpsert = vi.fn<(path: string, file: ChangedFile) => void>();
  const recordDelete = vi.fn<(path: string) => void>();
  const errors: unknown[] = [];
  const context: SyncChangeSourceContext = {
    async handleLocalChange(event) {
      if (event.operation !== "watch") throw new Error("Expected a watcher event");
      const file = await event.inspect();
      if (!file) return "ignored";
      if (file === "missing") recordDelete(event.path);
      else recordUpsert(event.path, file);
      return "queued";
    },
    hasActiveRemoteVaultSession: () => true,
    onError: (error) => {
      errors.push(error);
    },
  };
  return { context, recordUpsert, recordDelete, errors };
}

async function startWatching(context: SyncChangeSourceContext): Promise<void> {
  const probe = ".watch-ready";
  const stat = vi.spyOn(NodeSyncVaultAdapter.prototype, "statFile");
  try {
    source.start(context);
    await source.whenReady();
    // Chokidar emits ready after its scan. The polling backend can still be
    // taking its first directory snapshot. Observe a real event on an excluded
    // dotfile before making the single change under test.
    fs.writeFileSync(path.join(vaultPath, probe), "");
    await vi.waitFor(() => {
      if (!stat.mock.calls.some(([filePath]) => filePath === probe)) {
        const now = new Date();
        fs.utimesSync(vaultPath, now, now);
      }
      expect(stat).toHaveBeenCalledWith(probe);
    }, { timeout: 10_000 });
  } finally {
    stat.mockRestore();
  }
}

beforeEach(() => {
  // Resolve symlinked tmpdirs (e.g. /var -> /private/var on macOS) so watcher
  // event paths match the configured vault path.
  vaultPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "synch-watch-")));
  source = new NodeFsChangeSource({
    vaultPath,
    vaultAdapter: new NodeSyncVaultAdapter({
      vaultPath,
      getConfigDir: () => ".obsidian",
      getSyncFileRules: () => rules,
    }),
    eventDebounceMs: 10,
    reconcileDebounceMs: 10,
    // Native FS events can drop changes made right after the watcher becomes
    // ready (see NodeFsChangeSourceDeps.usePolling); poll for determinism.
    usePolling: true,
  });
});

afterEach(() => {
  source.stop();
  fs.rmSync(vaultPath, { recursive: true, force: true });
});

// Watcher setup and event delivery can be slow when test files run in
// parallel, so every test here gets a generous timeout.
describe("NodeFsChangeSource", { timeout: 15_000 }, () => {
  it("ignores symlink events and requests reconciliation without reporting an error", async () => {
    source.stop();
    const requestReconcile = vi.fn();
    source = new NodeFsChangeSource({
      vaultPath,
      vaultAdapter: new NodeSyncVaultAdapter({
        vaultPath, getConfigDir: () => ".obsidian", getSyncFileRules: () => rules,
      }),
      requestReconcile, eventDebounceMs: 10, reconcileDebounceMs: 10,
      usePolling: true,
    });
    const { context, recordUpsert, recordDelete, errors } = createContext();
    await startWatching(context);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "synch-watch-outside-"));
    try {
      const target = path.join(outside, "note.md");
      fs.writeFileSync(target, "outside content");
      fs.symlinkSync(target, path.join(vaultPath, "link.md"));
      await vi.waitFor(() => expect(requestReconcile).toHaveBeenCalled(), { timeout: 10_000 });
      expect(recordUpsert).not.toHaveBeenCalled();
      expect(recordDelete).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("lets the recorder read file contents under its state coordination", async () => {
    const { context, recordUpsert } = createContext();
    await startWatching(context);

    fs.writeFileSync(path.join(vaultPath, "note.md"), "hello");

    await vi.waitFor(() => {
      expect(recordUpsert).toHaveBeenCalled();
    }, { timeout: 10_000 });
    const [recordedPath, { readBytes, stat }] = recordUpsert.mock.calls[0]!;
    expect(recordedPath).toBe("note.md");
    expect(stat?.size).toBe(5);
    // A queued recorder reads the current file, not bytes captured by the watcher.
    fs.writeFileSync(path.join(vaultPath, "note.md"), "newer");
    expect(new TextDecoder().decode(await readBytes())).toBe("newer");
  });

  it("records upserts for files inside newly created folders", async () => {
    const { context, recordUpsert } = createContext();
    await startWatching(context);

    fs.mkdirSync(path.join(vaultPath, "notes", "deep"), { recursive: true });
    fs.writeFileSync(path.join(vaultPath, "notes", "deep", "a.md"), "x");

    await vi.waitFor(() => {
      expect(recordUpsert).toHaveBeenCalledWith(
        "notes/deep/a.md",
        expect.anything(),
      );
    }, { timeout: 10_000 });
  });

  it("records a delete when a file is removed", async () => {
    fs.writeFileSync(path.join(vaultPath, "gone.md"), "bye");
    const { context, recordDelete } = createContext();
    await startWatching(context);

    fs.unlinkSync(path.join(vaultPath, "gone.md"));

    await vi.waitFor(() => {
      expect(recordDelete).toHaveBeenCalledWith("gone.md");
    }, { timeout: 10_000 });
  });

  it("ignores the .synch state dir and atomic-write temp files", async () => {
    const { context, recordUpsert, recordDelete } = createContext();
    await startWatching(context);

    fs.mkdirSync(path.join(vaultPath, ".synch"));
    fs.writeFileSync(path.join(vaultPath, ".synch", "sync.sqlite"), "db");
    fs.writeFileSync(path.join(vaultPath, `${VAULT_TMP_FILE_MARKER}abc`), "tmp");
    fs.writeFileSync(path.join(vaultPath, "real.md"), "note");

    await vi.waitFor(() => {
      expect(recordUpsert).toHaveBeenCalledWith(
        "real.md",
        expect.anything(),
      );
    }, { timeout: 10_000 });
    const recordedPaths = recordUpsert.mock.calls.map(([filePath]) => filePath);
    expect(recordedPaths).toEqual(["real.md"]);
    expect(recordDelete).not.toHaveBeenCalled();
  });

  it("stops delivering events after stop()", async () => {
    const { context, recordUpsert } = createContext();
    await startWatching(context);
    source.stop();

    fs.writeFileSync(path.join(vaultPath, "late.md"), "late");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(recordUpsert).not.toHaveBeenCalled();
  });
});
