import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { SyncStateChangedError } from "@synch/sync-runtime/vault";
import { TFile } from "obsidian";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { supportsProtectedCopy } from "./replacements/host-files";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";
import { ObsidianVaultConfigSource } from "./vault-config-source";

function createAdapter() {
  const plugin = createTestPlugin();
  return { plugin, adapter: new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES) };
}

describe("ObsidianSyncVaultAdapter", () => {
  it("stops at pre-existing folders and never removes a replacement folder", async () => {
    const { adapter, plugin } = createAdapter();
    const disk = plugin.app.vault.adapter;
    await disk.mkdir("Manual");
    await adapter.mkdir("Manual");
    await adapter.mkdir("Manual/Auto");
    await adapter.pruneParents("Manual/Auto/note.md");
    expect(await disk.exists("Manual/Auto")).toBe(false);
    expect(await disk.exists("Manual")).toBe(true);
    await adapter.mkdir("Reused");
    adapter.forgetFolder("Reused");
    await adapter.pruneParents("Reused/note.md");
    expect(await disk.exists("Reused")).toBe(true);
  });

  it("leaves a hidden child created between the listing and removal intact", async () => {
    const { adapter, plugin } = createAdapter();
    const disk = plugin.app.vault.adapter;
    await adapter.mkdir("Notes");
    const remove = disk.rmdir.bind(disk);
    const spy = vi.spyOn(disk, "rmdir").mockImplementationOnce(async (path, recursive) => {
      await disk.write("Notes/.keep", "secret");
      await remove(path, recursive);
    });
    await adapter.pruneParents("Notes/note.md");
    expect(spy).toHaveBeenCalledWith("Notes", false);
    expect(await adapter.readBytes("Notes/.keep")).toEqual(new TextEncoder().encode("secret"));
  });

  it("allows sibling downloads to create the same parent folder", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    const mkdir = storage.mkdir.bind(storage);
    vi.spyOn(storage, "mkdir")
      .mockImplementationOnce(mkdir)
      .mockRejectedValueOnce(new Error("Folder already exists"));
    await Promise.all([adapter.mkdir("Notes"), adapter.mkdir("Notes")]);
    expect(await adapter.statKind("Notes")).toBe("folder");
  });

  it("surfaces failed folder creation if the path is absent, a file or only an alias", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    await storage.write("File", "preserve me");
    await storage.mkdir("Notes");
    const error = new Error("Cannot create folder");
    vi.spyOn(storage, "mkdir").mockRejectedValue(error);
    await expect(adapter.mkdir("Missing")).rejects.toBe(error);
    await expect(adapter.mkdir("File")).rejects.toBe(error);
    expect(await storage.read("File")).toBe("preserve me");
    const folder = await storage.stat("Notes");
    vi.spyOn(storage, "exists").mockImplementation(async (path, sensitive) => !sensitive || path.endsWith("/Sub"));
    vi.spyOn(storage, "stat").mockResolvedValue(folder);
    await expect(adapter.mkdir("notes")).rejects.toBe(error);
    await expect(adapter.mkdir("notes/Sub")).rejects.toBe(error);
  });

  it("finds attachments on disk even when the vault index omits them", async () => {
    const { adapter } = createAdapter();
    const path = "Attachments/photo.jpg";
    const bytes = Uint8Array.of(1, 2, 3);
    await adapter.writeBinary(path, bytes);
    expect(await adapter.listFiles()).toEqual([]);
    const file = await adapter.lookupFile(path);
    expect(file).toMatchObject({ path, size: 3 });
    expect(await file?.readBytes()).toEqual(bytes);
    expect(await adapter.lookupFile("missing.jpg")).toBeNull();
  });

  it("returns the stored spelling of each path segment for an unlisted alias", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    await adapter.mkdir("Private");
    await adapter.writeText("Private/Photo.jpg", "photo");
    const stat = await storage.stat("Private/Photo.jpg");
    vi.spyOn(storage, "stat").mockResolvedValue(stat);
    vi.spyOn(storage, "exists").mockImplementation(async (path, sensitive) =>
      !sensitive || path === "Private" || path === "Private/Photo.jpg");

    const file = await adapter.lookupFile("private/photo.jpg");
    expect(file?.path).toBe("Private/Photo.jpg");
    expect(await file?.readBytes()).toEqual(new TextEncoder().encode("photo"));
  });

  it("resolves Unicode aliases and refuses ambiguous sibling spellings", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    const requested = "cafe\u0301";
    vi.spyOn(storage, "exists").mockImplementation(async (_path, sensitive) => !sensitive);
    const list = vi.spyOn(storage, "list").mockResolvedValue({ folders: ["Café"], files: [] });
    expect(await adapter.resolvePath(requested)).toBe("Café");

    list.mockResolvedValue({ folders: ["Café", "CAFÉ"], files: [] });
    await expect(adapter.resolvePath(requested)).rejects.toThrow("Cannot resolve vault file spelling");
  });

  it("resolves existing folders before a download creates a new path", async () => {
    const { plugin, adapter } = createAdapter();
    await adapter.mkdir("Private");
    vi.spyOn(plugin.app.vault.adapter, "exists").mockImplementation(async (path, sensitive) =>
      path === "Private" || (!sensitive && path === "private"));
    expect(await adapter.resolvePath("private/new/photo.jpg")).toBe("Private/new/photo.jpg");
    expect(await adapter.resolvePath("other/new/photo.jpg")).toBe("other/new/photo.jpg");
  });

  it("refuses to infer deletion from conflicting or failed storage checks", async () => {
    const { plugin, adapter } = createAdapter();
    await adapter.writeText("note.md", "body");
    vi.spyOn(plugin.app.vault.adapter, "stat")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(adapter.lookupFile("note.md")).rejects.toThrow("Cannot confirm");
    await expect(adapter.lookupFile("note.md")).rejects.toThrow("storage unavailable");
  });

  it("reads the current size and modification time from disk for upload checks", async () => {
    const { plugin, adapter } = createAdapter();
    vi.spyOn(plugin.app.vault.adapter, "stat")
      .mockResolvedValueOnce({ type: "file", size: 7, mtime: 10, ctime: 1 })
      .mockResolvedValueOnce({ type: "file", size: 7, mtime: 11, ctime: 1 });
    expect(await adapter.statFile("note.md")).toEqual({ size: 7, mtime: 10, ctime: 1 });
    expect(await adapter.statFile("note.md")).toEqual({ size: 7, mtime: 11, ctime: 1 });
  });

  it("compares the current note inside the host update and preserves newer content", async () => {
    const { plugin, adapter } = createAdapter();
    const note = "\uFEFFnewer content";
    await adapter.writeText("note.md", note);
    expect(await adapter.writeTextIfUnchanged("note.md", "older content", "merge")).toBe(false);
    expect(await plugin.app.vault.adapter.read("note.md")).toBe(note);
    expect(await adapter.writeTextIfUnchanged("note.md", note, "\uFEFFmerge")).toBe(true);
    expect(await plugin.app.vault.adapter.read("note.md")).toBe("\uFEFFmerge");
    expect(await adapter.writeTextIfUnchanged("missing.md", note, "merge")).toBe(false);
    await adapter.mkdir("folder");
    expect(await adapter.writeTextIfUnchanged("folder", note, "merge")).toBe(false);
  });

  it("preserves malformed UTF-8 even when a lossy read would match the source text", async () => {
    const { plugin, adapter } = createAdapter();
    const malformed = Uint8Array.of(97, 255, 98);
    const process = vi.spyOn(plugin.app.vault.adapter, "process");
    await adapter.writeBinary("note.md", malformed);
    expect(await adapter.writeTextIfUnchanged("note.md", "a\uFFFDb", "merged")).toBe(false);
    expect(await adapter.readBytes("note.md")).toEqual(malformed);
    await adapter.writeText("note.md", "a\uFFFDb");
    expect(await adapter.writeTextIfUnchanged("note.md", "a\uFFFDb", "merged")).toBe(false);
    expect(adapter.canCompareTextForWrite(malformed)).toBe(false);
    expect(adapter.canCompareTextForWrite(new TextEncoder().encode("a\uFFFDb"))).toBe(false);
    expect(process).not.toHaveBeenCalled();
  });

  it("distinguishes aliases of parent folders from separate files on a case-sensitive vault", async () => {
    const { plugin, adapter } = createAdapter();
    await adapter.writeText("Notes/a.md", "first");
    await adapter.writeText("notes/a.md", "second");
    await adapter.mkdir("Notes");
    await adapter.mkdir("notes");
    expect(await adapter.areSameFilePaths("Notes/a.md", "notes/a.md")).toBe(false);

    vi.spyOn(plugin.app.vault.adapter, "exists").mockImplementation(async (path, sensitive) =>
      !sensitive || path !== "notes");
    expect(await adapter.areSameFilePaths("Notes/a.md", "notes/a.md")).toBe(true);
  });

  it("counts hidden siblings before renaming a parent folder", async () => {
    const { adapter } = createAdapter();
    await adapter.writeText("Notes/a.md", "note");
    expect(await adapter.isOnlyChild("Notes/a.md")).toBe(true);
    await adapter.writeText("Notes/.hidden", "local only");
    expect(await adapter.isOnlyChild("Notes/a.md")).toBe(false);
  });

  it("preserves a file created while an interrupted download is being installed", async () => {
    const { plugin, adapter } = createAdapter();
    expect(await supportsProtectedCopy(plugin.app.vault.adapter)).toBe(true);
    const copy = plugin.app.vault.adapter.copy.bind(plugin.app.vault.adapter);
    vi.spyOn(plugin.app.vault.adapter, "copy").mockImplementationOnce(async (source, path) => {
      await adapter.writeText(path, "new edit");
      await copy(source, path);
    });
    const payload = Uint8Array.of(1, 2);
    expect(await adapter.writeBytesIfAbsent("note.md", payload, "operation")).toBe(false);
    expect(await plugin.app.vault.adapter.read("note.md")).toBe("new edit");
    expect(await adapter.writeBytesIfAbsent("download.bin", payload, "operation")).toBe(true);
    expect(await adapter.readBytes("download.bin")).toEqual(payload);
    expect((await plugin.app.vault.adapter.list(plugin.manifest.dir!)).files).toEqual([]);
  });

  it("leaves a changed private copy intact, including when its ID is reused", async () => {
    const { plugin, adapter } = createAdapter();
    expect(await supportsProtectedCopy(plugin.app.vault.adapter)).toBe(true);
    const storage = plugin.app.vault.adapter;
    const copy = storage.copy.bind(storage);
    vi.spyOn(storage, "copy").mockImplementationOnce(async (source, path) => {
      await copy(source, path);
      await adapter.writeText(source, "edit");
    });
    const data = new TextEncoder().encode("note");
    expect(await adapter.writeBytesIfAbsent("a.md", data, "same")).toBe(true);
    expect(await adapter.writeBytesIfAbsent("b.md", data, "same")).toBe(false);
    const { files } = await storage.list(plugin.manifest.dir!);
    expect(files).toHaveLength(1);
    expect(await storage.read(files[0])).toBe("edit");
    expect(await storage.exists("b.md")).toBe(false);
  });

  it("discards a short private write without copying it to the destination", async () => {
    const { plugin, adapter } = createAdapter();
    expect(await supportsProtectedCopy(plugin.app.vault.adapter)).toBe(true);
    const storage = plugin.app.vault.adapter;
    const write = storage.writeBinary.bind(storage);
    const copy = vi.spyOn(storage, "copy");
    const full = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    vi.spyOn(storage, "writeBinary").mockImplementationOnce(async (path, data) => {
      await write(path, data.slice(0, 1));
      throw full;
    });
    await expect(adapter.writeBytesIfAbsent("download.bin", Uint8Array.of(1, 2), "operation")).rejects.toBe(full);
    expect(copy).not.toHaveBeenCalled();
    expect(await storage.exists("download.bin")).toBe(false);
    expect((await storage.list(plugin.manifest.dir!)).files).toEqual([]);
  });

  it("treats a note below a replaced parent as missing and propagates I/O errors", async () => {
    const { plugin, adapter } = createAdapter();
    const stat = vi.spyOn(plugin.app.vault.adapter, "stat");
    stat.mockRejectedValueOnce(Object.assign(new Error("not a directory"), { code: "ENOTDIR" }));
    expect(await adapter.statKind("replaced/note.md")).toBe(null);
    const failure = Object.assign(new Error("unavailable"), { code: "EIO" });
    stat.mockRejectedValueOnce(failure);
    await expect(adapter.statKind("note.md")).rejects.toBe(failure);
  });

  it.each([
    Object.assign(new Error("No space left on device"), { code: "ENOSPC" }),
    new Error("Native copy failed"),
  ])("propagates a copy error after it writes a partial destination (%s)", async (failure) => {
    const { plugin, adapter } = createAdapter();
    expect(await supportsProtectedCopy(plugin.app.vault.adapter)).toBe(true);
    const partial = Uint8Array.of(1);
    vi.spyOn(plugin.app.vault.adapter, "copy").mockImplementationOnce(async (_source, path) => {
      await adapter.writeBinary(path, partial);
      throw failure;
    });
    await expect(adapter.writeBytesIfAbsent("download.bin", Uint8Array.of(1, 2), "operation")).rejects.toBe(failure);
    expect(await adapter.readBytes("download.bin")).toEqual(partial);
    expect((await plugin.app.vault.adapter.list(plugin.manifest.dir!)).files).toEqual([]);
  });

  it("filters indexed snapshots in order and reads live rules after each yield", async () => {
    const plugin = createTestPlugin();
    const files = Array.from({ length: 1001 }, (_, i) => Object.assign(new TFile(), {
      path: `Notes/${i}.md`, stat: { size: i, mtime: 1, ctime: 1 },
    }));
    vi.spyOn(plugin.app.vault, "getFiles").mockReturnValue(files);
    const getRules = vi.fn(() => DEFAULT_SYNC_FILE_RULES)
      .mockReturnValueOnce(DEFAULT_SYNC_FILE_RULES)
      .mockReturnValueOnce({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Notes"] });
    const adapter = new ObsidianSyncVaultAdapter(plugin, getRules);
    const listed = await adapter.listFiles();
    expect(listed.map(file => file.size)).toEqual([...Array.from({ length: 500 }, (_, i) => i), 1000]);
    expect(getRules).toHaveBeenCalledTimes(4); // Three batches and the hidden folder list.
  });

  it("lists files from included hidden folders through the adapter", async () => {
    const plugin = createTestPlugin();
    await plugin.app.vault.adapter.mkdir(".assets");
    await plugin.app.vault.adapter.mkdir(".assets/nested");
    await plugin.app.vault.adapter.writeBinary(
      ".assets/nested/file.md",
      new TextEncoder().encode("hidden").buffer,
    );
    await plugin.app.vault.adapter.write(".assets/nested/ignored.tmp", "ignored");
    await plugin.app.vault.adapter.mkdir(".git");
    await plugin.app.vault.adapter.writeBinary(
      ".git/config",
      new TextEncoder().encode("ignored").buffer,
    );
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES,
      includedHiddenFolders: [".assets", ".git"],
    }));

    const filter = vi.spyOn(adapter, "filterSyncPaths");
    const files = await adapter.listFiles();

    expect(filter).toHaveBeenCalledWith([".assets/nested/file.md", ".assets/nested/ignored.tmp"]);
    expect(files.map((file) => file.path)).toEqual([".assets/nested/file.md"]);
    await expect(files[0]?.readBytes()).resolves.toEqual(
      new TextEncoder().encode("hidden"),
    );
    const indexed = vi.spyOn(plugin.app.vault, "getFiles");
    const read = vi.spyOn(plugin.app.vault.adapter, "readBinary");
    expect(await adapter.listHiddenFiles()).toMatchObject([{ path: ".assets/nested/file.md", size: 6 }]);
    expect(indexed).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("applies ignore patterns to hidden files without pruning unrelated siblings", async () => {
    const plugin = createTestPlugin();
    const storage = plugin.app.vault.adapter;
    await storage.mkdir(".assets");
    await storage.mkdir(".assets/sub");
    await storage.write(".assets/sub/ignored.md", "private");
    await storage.write(".assets/sub/photo.png", "image");
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"], excludedPatterns: ["*.md"],
    }));
    expect((await adapter.listHiddenFiles()).map(file => file.path)).toEqual([".assets/sub/photo.png"]);
  });

  it("visits overlapping hidden roots once and leaves the config folder to the settings source", async () => {
    const plugin = createTestPlugin();
    const { adapter: storage, configDir } = plugin.app.vault;
    for (const dir of [configDir, ".assets", ".assets/sub", ".assets/skip", ".git"]) await storage.mkdir(dir);
    await storage.write(".assets/sub/file.md", "file");
    await storage.write(".assets/skip/other.md", "excluded");
    await storage.write(`${configDir}/app.json`, "{}");
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, excludedFolders: [".assets/skip"],
      includedHiddenFolders: [configDir, ".git", ".assets/sub", ".assets", ".assets", ".assets/skip"],
    }));
    const stat = vi.spyOn(storage, "stat");
    const list = vi.spyOn(storage, "list");
    expect(await adapter.listHiddenFiles()).toMatchObject([{ path: ".assets/sub/file.md" }]);
    expect(list.mock.calls.map(([path]) => path)).toEqual([".assets/sub", ".assets"]);
    expect(stat.mock.calls.map(([path]) => path)).toEqual([".assets/sub", ".assets/sub/file.md", ".assets"]);
  });

  it("shares the scan stat limit across overlapping polls, full scans and settings on one adapter", async () => {
    const plugin = createTestPlugin();
    const { adapter: storage, configDir } = plugin.app.vault;
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"],
    }));
    const settings = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true,
    }));
    await storage.mkdir(".assets");
    await storage.mkdir(configDir);
    await storage.write(`${configDir}/app.json`, "{}");
    for (let i = 0; i < 8; i++) await storage.write(`.assets/${i}.md`, "file");
    const original = storage.stat.bind(storage);
    const full = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const stat = vi.spyOn(storage, "stat").mockImplementation(async path => {
      active++;
      peak = Math.max(peak, active);
      if (active === 4) full.resolve();
      if (path.endsWith(".md")) await gate.promise;
      const result = await original(path);
      active--;
      return result;
    });
    const poll = adapter.listHiddenFiles();
    await full.promise;
    const scan = adapter.listFiles();
    const config = settings.listFiles();
    const requestsBeforeRelease = stat.mock.calls.length;
    gate.resolve();
    const results = await Promise.all([poll, scan, config]);
    expect(results.map(files => files.length)).toEqual([8, 8, 1]);
    expect(requestsBeforeRelease).toBe(5);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });

  it.each(["missing", "folder", "io"])("drains outstanding hidden file stats before retrying a failed scan (%s)", async failure => {
    const plugin = createTestPlugin();
    const storage = plugin.app.vault.adapter;
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"],
    }));
    await storage.mkdir(".assets");
    const paths = Array.from({ length: 6 }, (_, i) => `.assets/${i}.md`);
    for (const path of paths) await storage.write(path, path);
    const original = storage.stat.bind(storage);
    const error = new Error("adapter I/O failed");
    const gate = Promise.withResolvers<void>();
    const stat = vi.spyOn(storage, "stat").mockImplementation(async path => {
      if (path === paths[0]) {
        if (failure === "io") throw error;
        return failure === "folder" ? original(".assets") : null;
      }
      if (path === paths[1]) await gate.promise;
      return original(path);
    });
    let settled = false;
    const listing = adapter.listHiddenFiles().catch((cause: unknown) => {
      settled = true;
      return cause;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const rejectedEarly = settled;
    gate.resolve();
    const result = await listing;
    expect(rejectedEarly).toBe(false);
    expect(stat.mock.calls.map(([path]) => path)).toEqual([".assets", ...paths.slice(0, 4)]);
    if (failure === "io") expect(result).toBe(error);
    else expect(result).toBeInstanceOf(SyncStateChangedError);
    stat.mockRestore();
    expect((await adapter.listHiddenFiles()).map(file => file.path)).toEqual(paths);
  });

  it("rejects a moved indexed file even when its hidden path has a replacement", async () => {
    const plugin = createTestPlugin();
    const vault = plugin.app.vault;
    const indexed = Object.assign(new TFile(), {
      path: ".assets/note.md", stat: { size: 3, mtime: 1, ctime: 1 },
    });
    vi.spyOn(vault, "getFiles").mockReturnValue([indexed]);
    vault.readBinary = file => vault.adapter.readBinary(file.path);
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"],
    }));
    await adapter.mkdir(".assets");
    await adapter.writeText(indexed.path, "one");

    const files = await adapter.listFiles();
    expect(files.map(file => file.path)).toEqual([".assets/note.md"]);
    await adapter.rename(indexed.path, "moved.md");
    indexed.path = "moved.md";
    await adapter.writeText(indexed.path, "new");
    await adapter.writeText(".assets/note.md", "two");
    const read = vi.spyOn(vault, "readBinary");
    await expect(files[0].readBytes()).rejects.toBeInstanceOf(SyncStateChangedError);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([true, false])("invalidates a scan when a file moves during a read (success: %s)", async success => {
    const { plugin, adapter } = createAdapter();
    const indexed = Object.assign(new TFile(), {
      path: "note.md", stat: { size: 3, mtime: 1, ctime: 1 },
    });
    vi.spyOn(plugin.app.vault, "getFiles").mockReturnValue([indexed]);
    plugin.app.vault.readBinary = async () => {
      await Promise.resolve();
      indexed.path = "moved.md";
      if (!success) throw new Error("File moved");
      return new ArrayBuffer(3);
    };
    const [listed] = await adapter.listFiles();
    await expect(listed.readBytes()).rejects.toBeInstanceOf(SyncStateChangedError);
  });
});
