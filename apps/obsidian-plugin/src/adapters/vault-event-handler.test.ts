import { TFile, type Plugin } from "obsidian";
import { describe, expect, it, vi } from "bun:test";

import type { SyncChangeSourceContext } from "@synch/sync-runtime";
import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { createTestPlugin } from "../test-support/test-plugin";
import { ROOT } from "./replacements/host-files";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { SyncVaultEventHandler } from "./vault-event-handler";
import { VaultEventReadiness } from "./startup-vault-changes";

type VaultEventCallback = (...args: unknown[]) => void;
type VaultEventName = "create" | "modify" | "rename" | "delete";

describe("SyncVaultEventHandler", () => {
  it("filters capture events across startup and delayed delivery but forwards the user's delete", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createTestPlugin();
    const mock = createPlugin(callbacks);
    plugin.app.vault.on = mock.app.vault.on;
    plugin.registerEvent = mock.registerEvent;
    const readiness = new VaultEventReadiness(plugin);
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
    const handleLocalChange = vi.fn<SyncChangeSourceContext["handleLocalChange"]>(async () => "queued");
    const onError = vi.fn();
    new SyncVaultEventHandler({
      plugin, readiness, vaultAdapter, handleLocalChange, onError,
      hasActiveRemoteVaultSession: () => true,
    }).register();
    const file = createFile("a.png");
    const id = crypto.randomUUID();
    const hidden = createFile(ROOT + "/" + id + ".source");
    const before = Uint8Array.of(1);
    const after = Uint8Array.of(2);
    await vaultAdapter.writeBinary(file.path, before);
    callbacks.rename?.(hidden, file.path);
    callbacks.delete?.(file);
    expect(await vaultAdapter.replaceAttachment(id, file.path, await hashBytes(before), await hashBytes(after), after)).toBe(true);
    await readiness.activate(new AbortController().signal);
    await vaultAdapter.finishReplacement(id);
    callbacks.rename?.(hidden, file.path);
    callbacks.delete?.(file);
    expect(handleLocalChange).toHaveBeenCalledTimes(2);
    for (const [event] of handleLocalChange.mock.calls) {
      if (event.operation !== "watch") throw new Error("Expected deferred delete");
      expect(await event.inspect()).toBeNull();
    }
    handleLocalChange.mockClear();
    await vaultAdapter.remove(file.path);
    const exists = vi.spyOn(plugin.app.vault.adapter, "exists");
    callbacks.delete?.(file);
    callbacks.create?.(createFile(file.path));
    expect(handleLocalChange.mock.calls.map(([event]) => event.operation)).toEqual(["watch", "create"]);
    expect(exists).not.toHaveBeenCalled();
    const [deleted] = handleLocalChange.mock.calls[0];
    if (deleted.operation !== "watch") throw new Error("Expected deferred delete");
    expect(await deleted.inspect()).toBe("missing");
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards events in order and keeps the original path while a file moves", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const signal = new AbortController();
    await readiness.activate(signal.signal);
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
    const readFile = vi.spyOn(vaultAdapter, "readFile").mockResolvedValue(new Uint8Array());
    const handleLocalChange = vi.fn<SyncChangeSourceContext["handleLocalChange"]>(async () => "queued");
    new SyncVaultEventHandler({
      readiness, plugin, handleLocalChange,
      vaultAdapter,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    }).register();

    const file = createFile("note.md");
    callbacks.modify?.(file);
    file.path = "moved.md";
    callbacks.delete?.(file);
    const [[edit, current], [removed]] = handleLocalChange.mock.calls;
    expect(edit).toMatchObject({ operation: "modify", path: "note.md" });
    expect(removed).toEqual({ operation: "delete", path: "moved.md" });
    expect(readFile).not.toHaveBeenCalled();
    if (edit.operation !== "modify") throw new Error("Expected a modification");
    file.stat = { ...file.stat, size: 42 };
    expect(edit.file.stat?.size).toBe(42);
    await edit.file.readBytes();
    expect(readFile).toHaveBeenCalledWith(file);
    expect(current?.()).toBe(true);
    signal.abort();
    expect(current?.()).toBe(false);
  });

  it("skips path rules for disconnected edits and checks a live rename in one batch", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const rules = vi.fn(() => DEFAULT_SYNC_FILE_RULES);
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, rules);
    const filter = vi.spyOn(vaultAdapter, "filterSyncPaths");
    const handleLocalChange = vi.fn().mockResolvedValue("queued");
    let connected = false;
    new SyncVaultEventHandler({
      plugin, readiness, vaultAdapter, handleLocalChange,
      hasActiveRemoteVaultSession: () => connected,
      onError: vi.fn(),
    }).register();
    const file = createFile("note.md");
    callbacks.create?.(file);
    callbacks.modify?.(file);
    await readiness.activate(new AbortController().signal);
    callbacks.create?.(file);
    callbacks.modify?.(file);
    expect(rules).not.toHaveBeenCalled();
    expect(handleLocalChange).not.toHaveBeenCalled();

    connected = true;
    callbacks.rename?.(file, ".hidden/old.md");
    expect(rules).toHaveBeenCalledOnce();
    expect(filter).toHaveBeenCalledWith([".hidden/old.md", "note.md"]);
    expect(handleLocalChange.mock.calls[0][0]).toMatchObject({
      operation: "rename", fromIncluded: false, file: expect.anything(),
    });
  });

  it.each([
    ["hidden/then.md", "now.md", false],
    ["hidden/then.md", "invalid\uD800.md", false],
    ["then.md", "hidden/now.md", false],
    ["then.md", "now.md", true],
  ] as const)("checks both %s and %s during startup replay", async (then, now, included) => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const file = createFile(then);
    plugin.app.vault.getAbstractFileByPath = () => file;
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["hidden"],
    }));
    const filter = vi.spyOn(vaultAdapter, "filterSyncPaths");
    const handleLocalChange = vi.fn().mockResolvedValue("queued");
    new SyncVaultEventHandler({
      plugin, readiness, vaultAdapter, handleLocalChange,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    }).register();
    callbacks.rename?.(file, "old.md");
    file.path = now;
    await readiness.activate(new AbortController().signal);
    expect(filter).toHaveBeenCalledWith(["old.md", then]);
    expect(handleLocalChange.mock.calls[0][0]).toMatchObject({
      path: then, fromIncluded: true, file: included ? expect.anything() : null,
    });
  });

  it("keeps a replacement file at the renamed path out of the original entry's history", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const original = createFile("moved.md");
    const replacement = createFile("moved.md");
    plugin.app.vault.getAbstractFileByPath = () => replacement;
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
    const readFile = vi.spyOn(vaultAdapter, "readFile");
    const handleLocalChange = vi.fn();
    new SyncVaultEventHandler({
      plugin,
      readiness,
      vaultAdapter,
      handleLocalChange,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    }).register();

    callbacks.rename?.(original, "original.md");
    await readiness.activate(new AbortController().signal);
    expect(handleLocalChange.mock.calls[0][0]).toEqual({
      operation: "rename", oldPath: "original.md", path: "moved.md", fromIncluded: true, file: null,
    });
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
    const handleLocalChange = vi.fn();
    const readiness = new VaultEventReadiness(plugin);
    await readiness.activate(new AbortController().signal);
    const handler = new SyncVaultEventHandler({
      readiness,
      plugin,
      vaultAdapter: new ObsidianSyncVaultAdapter(plugin, () => ({
        ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Skip"],
      })),
      handleLocalChange,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    });

    handler.register();
    callbacks.create?.(createFile("Skip/note.md"));
    callbacks.modify?.(createFile("Skip/note.md"));
    callbacks.rename?.(createFile("Skip/note.md"), "Skip/old.md");
    callbacks.delete?.(createFile("Skip/note.md"));
    await nextTask();

    expect(handleLocalChange).not.toHaveBeenCalled();
  });

  it("skips oversized local files and records file_sync_skipped diagnostics", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const vaultAdapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES,
      maxFileSizeMb: 5,
    }));
    const handleLocalChange = vi.fn().mockResolvedValue("queued");
    const record = vi.fn();
    new SyncVaultEventHandler({
      plugin,
      readiness,
      vaultAdapter,
      handleLocalChange,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
      diagnostics: {
        record,
        recordError: vi.fn(),
        clear: vi.fn(),
        subscribe: () => () => {},
        getSnapshot: () => ({ count: 0, text: "" }),
      },
    }).register();

    await readiness.activate(new AbortController().signal);
    const oversized = createFile("big.md");
    oversized.stat.size = 6 * 1024 * 1024;
    callbacks.modify?.(oversized);

    expect(handleLocalChange).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith({
      type: "file_sync_skipped",
      direction: "upload",
      operation: "modify",
      path: "big.md",
      reason: "max_file_size_exceeded",
    });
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
        configDir: ".obsidian",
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

async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
