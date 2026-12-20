import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { SyncStateChangedError } from "@synch/sync-runtime/vault";
import { TFile } from "obsidian";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { checkReplacements } from "./replacements/diagnostics";
import { supportsProtectedCopy } from "./replacements/host-files";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";

function createAdapter() {
  const plugin = createTestPlugin();
  return { plugin, adapter: new ObsidianSyncVaultAdapter(plugin, () => DEFAULT_SYNC_FILE_RULES) };
}

describe("ObsidianSyncVaultAdapter", () => {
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

  it("defers protected writes on a storage adapter that overwrites occupied destinations", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    const overwrite = vi.spyOn(storage, "copy").mockImplementation(async (source, destination) => {
      await storage.writeBinary(destination, await storage.readBinary(source));
    });
    await adapter.writeText("note.md", "local edit");
    expect(adapter.blockWrites).toEqual({ create: true, replaceText: true, replaceBinary: true, rename: true, remove: true });

    const results = await checkReplacements(storage);
    expect(results[0]).toMatchObject({ check: "collision", expected: "protected", actual: "overwritten" });
    expect(adapter.blockWrites).toEqual({ create: false, replaceText: true, replaceBinary: false, rename: false, remove: false });

    const attempts = overwrite.mock.calls.length;
    expect(await adapter.writeBytesIfAbsent("note.md", Uint8Array.of(42), "operation")).toBe(false);
    expect(overwrite.mock.calls).toHaveLength(attempts);
    expect(await storage.read("note.md")).toBe("local edit");
    expect(await adapter.writeTextIfUnchanged("note.md", "local edit", "updated")).toBe(true);
    expect(await storage.read("note.md")).toBe("updated");

    overwrite.mockRestore();
    expect((await checkReplacements(storage))[0]?.actual).toBe("protected");
    expect(adapter.blockWrites).toEqual({ create: true, replaceText: true, replaceBinary: true, rename: true, remove: true });
    expect(await adapter.writeBytesIfAbsent("new.bin", Uint8Array.of(42), "operation")).toBe(true);
  });

  it("learns an unsupported copy capability during sync and retries transient probe errors", async () => {
    const { plugin, adapter } = createAdapter();
    const storage = plugin.app.vault.adapter;
    const overwrite = vi.spyOn(storage, "copy").mockImplementation(async (source, destination) => {
      await storage.writeBinary(destination, await storage.readBinary(source));
    });
    const error = Object.assign(new Error("storage temporarily unavailable"), { code: "EIO" });
    overwrite.mockRejectedValueOnce(error);

    await expect(adapter.writeBytesIfAbsent("download.bin", Uint8Array.of(42), "operation")).rejects.toBe(error);
    expect(adapter.blockWrites.create).toBe(true);
    expect(await adapter.writeBytesIfAbsent("download.bin", Uint8Array.of(42), "operation")).toBe(false);
    expect(adapter.blockWrites.create).toBe(false);
    expect(await storage.exists("download.bin")).toBe(false);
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
    await plugin.app.vault.adapter.mkdir(".git");
    await plugin.app.vault.adapter.writeBinary(
      ".git/config",
      new TextEncoder().encode("ignored").buffer,
    );
    const adapter = new ObsidianSyncVaultAdapter(plugin, () => ({
      ...DEFAULT_SYNC_FILE_RULES,
      includedHiddenFolders: [".assets", ".git"],
    }));

    const files = await adapter.listFiles();

    expect(files.map((file) => file.path)).toEqual([".assets/nested/file.md"]);
    await expect(files[0]?.readBytes()).resolves.toEqual(
      new TextEncoder().encode("hidden"),
    );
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
