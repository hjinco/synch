import { TFile, type Plugin, type TAbstractFile } from "obsidian";
import { describe, expect, it, vi } from "vitest";

import type { SyncChangeSourceContext } from "@synch/sync-client/engine";
import type { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { SyncVaultEventHandler } from "./vault-event-handler";
import { VaultEventReadiness } from "./startup-vault-changes";

type VaultEventCallback = (...args: unknown[]) => void;
type VaultEventName = "create" | "modify" | "rename" | "delete";

describe("SyncVaultEventHandler", () => {
  it("records vault events in the order Obsidian emits them", async () => {
    const read = createDeferred<Uint8Array>();
    const recorded: string[] = [];
    const callbacks: Partial<Record<"modify" | "delete", VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const notifyLocalChange = vi.fn();
    const onError = vi.fn();
    const onFileQueued = vi.fn();
    const runLocalMutationWork = createSerialQueue();
    const readiness = new VaultEventReadiness(plugin);
    await readiness.activate(new AbortController().signal);
    const handler = new SyncVaultEventHandler({
      readiness,
      plugin,
      vaultAdapter: {
        asSyncableFile: (file: TAbstractFile) => file as TFile,
        isSyncablePath: () => true,
        readFile: async () => await read.promise,
      } as unknown as ObsidianSyncVaultAdapter,
      eventRecorder: {
        async recordUpsert(path, bytes) {
          recorded.push(`upsert:${path}:${new TextDecoder().decode(bytes)}`);
          return true;
        },
        async recordDelete(path) {
          recorded.push(`delete:${path}`);
          return true;
        },
        async recordRename() {
          throw new Error("rename should not be recorded in this test");
        },
      } satisfies SyncChangeSourceContext["eventRecorder"],
      notifyLocalChange,
      runLocalMutationWork,
      hasActiveRemoteVaultSession: () => true,
      onError,
      onFileQueued,
    });

    handler.register();
    callbacks.modify?.(createFile("note.md"));
    callbacks.delete?.(createFile("note.md"));
    await nextTask();

    expect(recorded).toEqual([]);

    read.resolve(new TextEncoder().encode("modified"));
    await eventually(() => {
      expect(recorded).toEqual(["upsert:note.md:modified", "delete:note.md"]);
    });
    expect(notifyLocalChange).toHaveBeenCalledTimes(2);
    expect(onFileQueued).toHaveBeenNthCalledWith(1, {
      operation: "modify",
      path: "note.md",
      oldPath: undefined,
    });
    expect(onFileQueued).toHaveBeenNthCalledWith(2, {
      operation: "delete",
      path: "note.md",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps a replacement file at the renamed path out of the original entry's history", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const original = createFile("moved.md");
    const replacement = createFile("moved.md");
    plugin.app.vault.getAbstractFileByPath = () => replacement;
    const readFile = vi.fn();
    const recordDelete = vi.fn(async () => true);
    const recordRename = vi.fn();
    new SyncVaultEventHandler({
      plugin,
      readiness,
      vaultAdapter: { isSyncablePath: () => true, readFile } as unknown as ObsidianSyncVaultAdapter,
      runLocalMutationWork: createSerialQueue(),
      eventRecorder: { recordDelete, recordRename, recordUpsert: vi.fn() },
      hasActiveRemoteVaultSession: () => true,
      notifyLocalChange: vi.fn(),
      onError: vi.fn(),
    }).register();

    callbacks.rename?.(original, "original.md");
    await readiness.activate(new AbortController().signal);
    expect(recordDelete).toHaveBeenCalledWith("original.md");
    expect(recordRename).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("drops startup changes on disconnect and ignores events from an aborted connection", async () => {
    const plugin = createPlugin({});
    const readiness = new VaultEventReadiness(plugin);
    const replay = vi.fn().mockResolvedValue(undefined);
    readiness.registerReplay(replay);
    const file = createFile("a.md");
    readiness.capture({ operation: "delete", path: file.path }, file);
    readiness.discard();
    readiness.capture({ operation: "delete", path: file.path }, file);
    const replacement = new AbortController();
    await readiness.activate(replacement.signal);
    expect(replay).not.toHaveBeenCalled();
    expect(readiness.activeConnection).toBe(replacement.signal);
    replacement.abort();
    expect(readiness.activeConnection).toBeNull();
  });

  it("ignores files filtered out by the vault adapter before scheduling work", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const notifyLocalChange = vi.fn();
    const scheduleLocalMutation = vi.fn();
    const recordUpsert = vi.fn();
    const recordRename = vi.fn();
    const recordDelete = vi.fn();
    const readiness = new VaultEventReadiness(plugin);
    await readiness.activate(new AbortController().signal);
    const handler = new SyncVaultEventHandler({
      readiness,
      plugin,
      vaultAdapter: {
        asSyncableFile: () => null,
        isSyncablePath: () => false,
        readFile: async () => new Uint8Array(),
      } as unknown as ObsidianSyncVaultAdapter,
      eventRecorder: {
        recordUpsert,
        recordRename,
        recordDelete,
      } satisfies SyncChangeSourceContext["eventRecorder"],
      notifyLocalChange,
      runLocalMutationWork: async (work) => {
        scheduleLocalMutation();
        return await work();
      },
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    });

    handler.register();
    callbacks.create?.(createFile("large.md", 101));
    callbacks.modify?.(createFile("large.md", 101));
    callbacks.rename?.(createFile("large.md", 101), "old-large.md");
    callbacks.delete?.(createFile("large.md", 101));
    await nextTask();

    expect(scheduleLocalMutation).not.toHaveBeenCalled();
    expect(recordUpsert).not.toHaveBeenCalled();
    expect(recordRename).not.toHaveBeenCalled();
    expect(recordDelete).not.toHaveBeenCalled();
    expect(notifyLocalChange).not.toHaveBeenCalled();
  });
});

function createPlugin(
  callbacks: Partial<Record<VaultEventName, VaultEventCallback>>,
): Plugin {
  return {
    registerEvent: vi.fn(),
    app: {
      loadLocalStorage: vi.fn(() => null),
      saveLocalStorage: vi.fn(),
      vault: {
        on: vi.fn((eventName: string, callback: VaultEventCallback) => {
          if (
            eventName === "create" ||
            eventName === "modify" ||
            eventName === "rename" ||
            eventName === "delete"
          ) {
            callbacks[eventName] = callback;
          }
          return {};
        }),
      },
    },
  } as unknown as Plugin;
}

function createFile(path: string, size = 0): TFile {
  return Object.assign(new TFile(), { path, stat: { size, mtime: 1, ctime: 1 } });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((next) => {
    resolve = next;
  });

  return { promise, resolve };
}

function createSerialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let queue: Promise<void> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

async function eventually(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await nextTask();
    }
  }

  throw lastError;
}

async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
