import { hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { hasDifferentParentFolder, parentFolder, pruneEmptyParentFolders } from "./empty-folders";
import { ObsidianSyncVaultAdapter } from "./vault-adapter";

function createSetup(initialEnabled = false, configDir?: string) {
  let enabled = initialEnabled;
  const controller = new AbortController();
  const plugin = createTestPlugin({ configDir });
  const adapter = new ObsidianSyncVaultAdapter(
    plugin,
    () => DEFAULT_SYNC_FILE_RULES,
    () => controller.signal,
    undefined,
    () => enabled,
  );
  return {
    plugin,
    storage: plugin.app.vault.adapter,
    adapter,
    controller,
    setEnabled(next: boolean) {
      enabled = next;
    },
  };
}

describe("empty folder helpers", () => {
  it("extracts parent folders and compares parent paths case-insensitively", () => {
    expect(parentFolder("note.md")).toBe("");
    expect(parentFolder("Notes/note.md")).toBe("Notes");
    expect(parentFolder("A/B/C/note.md")).toBe("A/B/C");

    expect(hasDifferentParentFolder("note.md", null)).toBe(false);
    expect(hasDifferentParentFolder("Notes/a.md", null)).toBe(true);
    expect(hasDifferentParentFolder("Notes/a.md", "Notes/b.md")).toBe(false);
    expect(hasDifferentParentFolder("Notes/a.md", "notes/b.md")).toBe(false);
    expect(hasDifferentParentFolder("Notes/a.md", "Archive/a.md")).toBe(true);
    expect(hasDifferentParentFolder("Notes/Sub/a.md", "Notes/a.md")).toBe(true);
  });
});

describe("ObsidianSyncVaultAdapter empty folder cleanup", () => {
  it("leaves empty folders untouched when disabled (default)", async () => {
    const { storage, adapter } = createSetup(false);
    await storage.mkdir("Projects");
    await storage.mkdir("Projects/Sub");
    await storage.write("Projects/Sub/note.md", "body");

    await adapter.remove("Projects/Sub/note.md");

    expect(await storage.exists("Projects/Sub/note.md")).toBe(false);
    expect(await storage.exists("Projects/Sub")).toBe(true);
    expect(await storage.exists("Projects")).toBe(true);
  });

  it("prunes nested empty parent folders after remove when enabled", async () => {
    const { storage, adapter } = createSetup(true);
    await storage.mkdir("A");
    await storage.mkdir("A/B");
    await storage.mkdir("A/B/C");
    await storage.write("A/B/C/note.md", "body");

    await adapter.remove("A/B/C/note.md");

    expect(await storage.exists("A/B/C/note.md")).toBe(false);
    expect(await storage.exists("A/B/C")).toBe(false);
    expect(await storage.exists("A/B")).toBe(false);
    expect(await storage.exists("A")).toBe(false);
  });

  it.each([
    ["another markdown note", "Projects/other.md"],
    ["a non-markdown attachment", "Projects/photo.png"],
    ["a hidden dotfile", "Projects/.gitkeep"],
    ["a macOS metadata file", "Projects/.DS_Store"],
  ])("stops pruning at a folder containing %s", async (_label, siblingPath) => {
    const { storage, adapter } = createSetup(true);
    await storage.mkdir("Projects");
    await storage.mkdir("Projects/EmptyChild");
    await storage.write(siblingPath, "keep");
    await storage.write("Projects/EmptyChild/note.md", "body");

    await adapter.remove("Projects/EmptyChild/note.md");

    expect(await storage.exists("Projects/EmptyChild")).toBe(false);
    expect(await storage.exists("Projects")).toBe(true);
    expect(await storage.exists(siblingPath)).toBe(true);
  });

  it("never removes folders that still have non-empty sibling subfolders", async () => {
    const { storage, adapter } = createSetup(true);
    await storage.mkdir("Work");
    await storage.mkdir("Work/Deleted");
    await storage.mkdir("Work/Excluded");
    await storage.write("Work/Excluded/local.pdf", "pdf");
    await storage.write("Work/Deleted/note.md", "body");

    await adapter.remove("Work/Deleted/note.md");

    expect(await storage.exists("Work/Deleted")).toBe(false);
    expect(await storage.exists("Work")).toBe(true);
    expect(await storage.exists("Work/Excluded/local.pdf")).toBe(true);
  });

  it("prunes empty source folders after v3 moveVerifiedFile delete and cross-folder move", async () => {
    const { storage, adapter } = createSetup(true);
    const bytes = new TextEncoder().encode("payload");
    const hash = await hashBytes(bytes);

    await storage.mkdir("Old");
    await storage.mkdir("Old/Nested");
    await storage.write("Old/Nested/deleted.md", "payload");
    expect(await adapter.moveVerifiedFile("Old/Nested/deleted.md", null, hash, bytes.length, `${crypto.randomUUID()}-1`)).toBe(true);
    expect(await storage.exists("Old/Nested")).toBe(false);
    expect(await storage.exists("Old")).toBe(false);

    await storage.mkdir("Source");
    await storage.mkdir("Source/Sub");
    await storage.mkdir("Dest");
    await storage.write("Source/Sub/moved.md", "payload");
    expect(await adapter.moveVerifiedFile("Source/Sub/moved.md", "Dest/moved.md", hash, bytes.length, `${crypto.randomUUID()}-2`)).toBe(true);
    expect(await storage.exists("Dest/moved.md")).toBe(true);
    expect(await storage.exists("Source/Sub")).toBe(false);
    expect(await storage.exists("Source")).toBe(false);
  });

  it("does not prune when moveVerifiedFile fails, stays in the same folder, or is disabled", async () => {
    const { storage, adapter, setEnabled } = createSetup(true);
    const bytes = new TextEncoder().encode("payload");
    const hash = await hashBytes(bytes);

    await storage.mkdir("Keep");
    await storage.write("Keep/a.md", "payload");
    expect(await adapter.moveVerifiedFile("Keep/a.md", "Keep/b.md", hash, bytes.length, `${crypto.randomUUID()}-1`)).toBe(true);
    expect(await storage.exists("Keep")).toBe(true);
    expect(await storage.exists("Keep/b.md")).toBe(true);

    // Failed hash check returns false and leaves folder intact.
    expect(await adapter.moveVerifiedFile("Keep/b.md", null, "wrong-hash", bytes.length, `${crypto.randomUUID()}-2`)).toBe(false);
    expect(await storage.exists("Keep")).toBe(true);

    // Disabling live immediately stops pruning on the same adapter.
    setEnabled(false);
    expect(await adapter.moveVerifiedFile("Keep/b.md", null, hash, bytes.length, `${crypto.randomUUID()}-3`)).toBe(true);
    expect(await storage.exists("Keep/b.md")).toBe(false);
    expect(await storage.exists("Keep")).toBe(true);
  });

  it("prunes empty source folders after rename across folders, but skips same-folder and case-alias renames", async () => {
    const { storage, adapter } = createSetup(true);
    await storage.mkdir("From");
    await storage.mkdir("From/Deep");
    await storage.mkdir("To");
    await storage.write("From/Deep/note.md", "body");

    await adapter.rename("From/Deep/note.md", "To/note.md");
    expect(await storage.exists("From/Deep")).toBe(false);
    expect(await storage.exists("From")).toBe(false);
    expect(await storage.exists("To/note.md")).toBe(true);

    const rmdir = vi.spyOn(storage, "rmdir");
    await adapter.rename("To/note.md", "To/renamed.md");
    await adapter.rename("To/renamed.md", "to/renamed.md");
    expect(rmdir).not.toHaveBeenCalled();
  });

  it("never removes the vault configDir, folders inside configDir, .trash, or forbidden folders", async () => {
    const { plugin, storage, adapter } = createSetup(true, ".custom-obsidian");
    const configDir = plugin.app.vault.configDir;

    await storage.mkdir(configDir);
    await storage.mkdir(`${configDir}/snippets`);
    await storage.write(`${configDir}/snippets/theme.css`, "body {}");
    await adapter.remove(`${configDir}/snippets/theme.css`);
    expect(await storage.exists(`${configDir}/snippets`)).toBe(true);
    expect(await storage.exists(configDir)).toBe(true);

    await storage.mkdir(".trash");
    await storage.mkdir(".trash/sub");
    await storage.write(".trash/sub/old.md", "old");
    await adapter.remove(".trash/sub/old.md");
    expect(await storage.exists(".trash/sub")).toBe(true);
    expect(await storage.exists(".trash")).toBe(true);

    await storage.mkdir(".git");
    await storage.mkdir(".git/objects");
    await storage.write(".git/objects/ref", "ref");
    await adapter.remove(".git/objects/ref");
    expect(await storage.exists(".git/objects")).toBe(true);
    expect(await storage.exists(".git")).toBe(true);
  });

  it("never fails remove if a file is created concurrently before rmdir (ENOTEMPTY) or connection aborts", async () => {
    const { storage, adapter, controller } = createSetup(true);
    await storage.mkdir("Race");
    await storage.mkdir("Race/Child");
    await storage.write("Race/Child/note.md", "body");

    const realRmdir = storage.rmdir.bind(storage);
    vi.spyOn(storage, "rmdir").mockImplementationOnce(async (path, recursive) => {
      // Simulate a concurrent user save landing between list() and rmdir().
      await storage.write(`${path}/new-draft.md`, "fresh");
      return realRmdir(path, recursive);
    });

    await adapter.remove("Race/Child/note.md");
    expect(await storage.exists("Race/Child/note.md")).toBe(false);
    expect(await storage.read("Race/Child/new-draft.md")).toBe("fresh");
    expect(await storage.exists("Race/Child")).toBe(true);
    expect(await storage.exists("Race")).toBe(true);

    // Aborted signal stops pruning cleanly.
    await storage.mkdir("Aborted");
    await storage.write("Aborted/note.md", "body");
    controller.abort();
    await adapter.remove("Aborted/note.md");
    expect(await storage.exists("Aborted")).toBe(true);
  });

  it("handles adapters without rmdir gracefully", async () => {
    const { storage } = createSetup(true);
    await storage.mkdir("NoRmdir");
    const withoutRmdir = Object.assign(Object.create(storage), { rmdir: undefined });
    await pruneEmptyParentFolders(withoutRmdir, "NoRmdir/note.md", ".test-config");
    expect(await storage.exists("NoRmdir")).toBe(true);
  });
});
