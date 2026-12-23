import { SyncContentRuntime, createAdaptiveBudget } from "@synch/sync-runtime/testing";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { fileReads, listing, vaultFiles } from "@synch/sync-runtime/testing/integration";
import { Platform, TFile } from "obsidian";
import { afterEach, expect, it, vi } from "bun:test";
import { createTestPlugin } from "../test-support/test-plugin";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";

const original = { ...Platform };
afterEach(() => {
  Object.assign(Platform, original);
});

it.each([false, true])(
  "uses readBinary for scans, uploads and live verification (mobile %s)",
  async (mobile) => {
    Object.assign(Platform, { isMobile: mobile, isDesktop: !mobile });
    const plugin = createTestPlugin();
    const vault = plugin.app.vault;
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
    const path = "note.md";
    const file = Object.assign(new TFile(), { path, stat: { size: 3, mtime: 1, ctime: 1 } });
    vi.spyOn(vault, "getFiles").mockReturnValue([file]);
    vault.readBinary = vi.fn(async (file) => vault.adapter.readBinary(file.path));
    const read = vi.spyOn(vault.adapter, "readBinary");
    const forbidden = vi.fn(() => {
      throw new Error("Unexpected filesystem access");
    });
    if (!mobile)
      Object.assign(vault.adapter, {
        getBasePath: forbidden,
        getFullPath: forbidden,
        readRange: forbidden,
      });
    Object.assign(adapter, { readBlock: forbidden });
    const byteBudget = createAdaptiveBudget(mobile, undefined, {}, {});
    const contentRuntime = new SyncContentRuntime({ byteBudget });
    try {
      await adapter.writeText(path, "abc");
      const scan = await listing({ scanner: adapter, contentRuntime }).list();
      expect(scan.canSnapshot).toBe(true);
      const first = await scan.hashListed(0, 3);
      expect(vault.readBinary).toHaveBeenCalledExactlyOnceWith(file);
      expect(read).toHaveBeenCalledTimes(1);
      const files = fileReads(adapter, contentRuntime);
      await expect(files.readSnapshot(path, 2)).rejects.toThrow(/limit/);
      expect(read).toHaveBeenCalledTimes(1);
      await expect(files.readSnapshot(path, 3)).resolves.toEqual(new TextEncoder().encode("abc"));
      expect(read).toHaveBeenCalledTimes(2);
      await adapter.writeText(path, "xyz");
      expect((await files.readAndHash(path, 3)).hash).not.toBe(first);
      expect(read).toHaveBeenCalledTimes(3);
      expect(forbidden).not.toHaveBeenCalled();
    } finally {
      await contentRuntime.dispose();
      byteBudget.dispose();
    }
  },
);

const copyOperations = ["create", "replaceBinary", "rename", "remove"];
const captureOperations = ["replaceBinary", "rename", "remove"];
it.each([
  ["copy", copyOperations],
  ["writeBinary", copyOperations],
  ["process", ["replaceText"]],
  ["rename", captureOperations],
  ["remove", copyOperations],
  ["exists", copyOperations],
  ["list", captureOperations],
  ["mkdir", copyOperations],
  ["stat", [...copyOperations, "read"]],
  ["readBinary", [...copyOperations, "read"]],
] as const)("checks dependencies when the storage adapter loses %s", (method, unavailable) => {
  const plugin = createTestPlugin();
  const adapter = new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES);
  const { blockAccess } = vaultFiles(adapter);
  const operations = [...copyOperations, "replaceText", "read"];
  expect(operations.every(blockAccess)).toBe(true);
  Object.assign(plugin.app.vault.adapter, { [method]: undefined });
  expect(operations.filter((op) => !blockAccess(op))).toEqual([...unavailable]);
  expect(blockAccess("range")).toBe(false);
});
