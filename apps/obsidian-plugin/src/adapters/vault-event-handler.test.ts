import { TFile, type Plugin, type TAbstractFile } from "obsidian";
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
    const readFile = vi.fn(async () => new Uint8Array());
    const handleLocalChange = vi.fn<SyncChangeSourceContext["handleLocalChange"]>(async () => "queued");
    new SyncVaultEventHandler({
      readiness, plugin, handleLocalChange,
      vaultAdapter: {
        asSyncableFile: (file: TAbstractFile) => file as TFile,
        isSyncablePath: () => true, readFile,
      } as unknown as ObsidianSyncVaultAdapter,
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

  it("keeps a replacement file at the renamed path out of the original entry's history", async () => {
    const callbacks: Partial<Record<VaultEventName, VaultEventCallback>> = {};
    const plugin = createPlugin(callbacks);
    const readiness = new VaultEventReadiness(plugin);
    const original = createFile("moved.md");
    const replacement = createFile("moved.md");
    plugin.app.vault.getAbstractFileByPath = () => replacement;
    const readFile = vi.fn();
    const handleLocalChange = vi.fn();
    new SyncVaultEventHandler({
      plugin,
      readiness,
      vaultAdapter: { isSyncablePath: () => true, readFile } as unknown as ObsidianSyncVaultAdapter,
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
      vaultAdapter: {
        asSyncableFile: () => null,
        isSyncablePath: () => false,
        readFile: async () => new Uint8Array(),
      } as unknown as ObsidianSyncVaultAdapter,
      handleLocalChange,
      hasActiveRemoteVaultSession: () => true,
      onError: vi.fn(),
    });

    handler.register();
    callbacks.create?.(createFile("large.md", 101));
    callbacks.modify?.(createFile("large.md", 101));
    callbacks.rename?.(createFile("large.md", 101), "old-large.md");
    callbacks.delete?.(createFile("large.md", 101));
    await nextTask();

    expect(handleLocalChange).not.toHaveBeenCalled();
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

async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
