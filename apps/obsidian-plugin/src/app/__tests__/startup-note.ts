import { TFile, type Plugin } from "obsidian";
import { vi } from "bun:test";

import { encryptSyncBlob } from "@synch/sync-runtime/testing/crypto";
import { hashBytes } from "@synch/sync-runtime/content";
import type { SyncStore } from "@synch/sync-runtime/store";

/** A synced note whose TFile follows renames, as it does in Obsidian. */
export async function seedStartupNote(plugin: Plugin, store: SyncStore, vaultKey: Uint8Array) {
  const { vault } = plugin.app;
  const file = Object.assign(new TFile(), {
    path: "original.md",
    stat: { size: 4, mtime: 1, ctime: 1 },
  });
  type EventName = "create" | "modify" | "rename" | "delete";
  const handlers = new Map<EventName, (file: TFile, oldPath?: string) => void>();
  Object.assign(plugin, { registerEvent: vi.fn() });
  Object.assign(vault, {
    on: (name: EventName, handler: (file: TFile, oldPath?: string) => void) =>
      handlers.set(name, handler),
    getFiles: () => [file],
    getAbstractFileByPath: (path: string) => (path === file.path ? file : null),
    readBinary: (current: TFile) => vault.adapter.readBinary(current.path),
  });

  const stat = vault.adapter.stat.bind(vault.adapter);
  vi.spyOn(vault.adapter, "stat").mockImplementation(async (path) =>
    path === file.path ? { type: "file", ...file.stat } : stat(path),
  );
  await vault.adapter.write(file.path, "seed");
  const bytes = new Uint8Array(await vault.readBinary(file));
  const entry = {
    entryId: "synced-note",
    path: file.path,
    revision: 3,
    blobId: "original-blob",
    hash: await hashBytes(bytes),
    deleted: false,
    updatedAt: 1,
    localMtime: file.stat.mtime,
    localSize: file.stat.size,
  };
  await store.putBlob({
    blobId: entry.blobId,
    hash: entry.hash,
    cachedAt: 1,
    encryptedBytes: await encryptSyncBlob(vaultKey, bytes, { blobId: entry.blobId }),
  });
  await store.upsertEntry(entry);

  function emit(operation: EventName, current: TFile, oldPath?: string): void {
    const handler = handlers.get(operation);
    if (!handler) throw new Error(`No vault listener registered for ${operation}`);
    handler(current, oldPath);
  }

  return {
    file,
    entry,
    emit,
    async rename(path: string) {
      const oldPath = file.path;
      await vault.adapter.rename(oldPath, path);
      file.path = path;
      emit("rename", file, oldPath);
    },
    async edit(text: string) {
      await vault.adapter.write(file.path, text);
      file.stat.size = new TextEncoder().encode(text).byteLength;
      file.stat.mtime++;
      emit("modify", file);
    },
  };
}
