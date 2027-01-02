import { describe, expect, it, vi } from "bun:test";
import { TFile, TFolder, type Plugin } from "obsidian";

import { TextFileView, WorkspaceLeaf as TestLeaf } from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { SynchConflictController } from "./conflict-controller";
import { SynchPluginController } from "../../app/plugin-controller";
import { createTestPlugin } from "../../test-support/test-plugin";
import { SynchConflictView, type ConflictViewController } from "./conflict-view";
import type { ConflictAction } from "./conflict-files";
import { snapshotForBulk, type ConflictPreview } from "./conflict-preview";
import type { WorkspaceLeaf } from "obsidian";

const copyPath = "note.sync-conflict-20260424-001419.md";

interface FakeFile {
  path: string;
  content: string | Uint8Array;
  mtime: number;
  size: number;
}

/**
 * Minimal in-memory vault: enough to exercise the controller's listing and
 * resolution paths without Obsidian. Uses the real `TFile`/`TFolder` test stubs
 * so the controller's `instanceof` checks behave as they do at runtime.
 */
function createVault(initial: FakeFile[]) {
  const withStat = (file: FakeFile) => {
    const handle = Object.assign(new TFile(), { path: file.path });
    // The controller reads `stat`, which Obsidian populates on real vault files.
    Object.assign(handle, { stat: { size: file.size, mtime: file.mtime } });
    return { ...file, handle };
  };
  const files = new Map(initial.map((file) => [file.path, withStat(file)]));
  const folders = new Set<string>();

  const text = (content: string | Uint8Array): string =>
    typeof content === "string" ? content : new TextDecoder().decode(content);
  const handleFor = (path: string) => files.get(path)?.handle;

  return {
    files,
    folders,
    trashed: [] as string[],
    getFiles: () => [...files.values()].map((file) => file.handle),
    getAbstractFileByPath: (path: string) =>
      handleFor(path) ?? (folders.has(path) ? Object.assign(new TFolder(), { path }) : null),
    cachedRead: async (target: { path: string }) => text(files.get(target.path)!.content),
    // Preserve raw bytes rather than round-tripping through a string, so a
    // binary fixture stays binary.
    readBinary: async (target: { path: string }) => {
      const content = files.get(target.path)!.content;
      const bytes = typeof content === "string"
        ? new TextEncoder().encode(content)
        : content;
      const buffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buffer).set(bytes);
      return buffer;
    },
    modify: async (target: { path: string }, content: string) => {
      const file = files.get(target.path);
      if (file) {
        file.content = content;
        file.size = content.length;
        Object.assign(file.handle, { stat: { size: file.size, mtime: file.mtime } });
      }
    },
    // Like Vault.process, invoke the synchronous callback and commit without
    // an awaited boundary between reading the current content and writing it.
    process: async (target: { path: string }, update: (current: string) => string) => {
      const file = files.get(target.path);
      if (!file) throw new Error(`File not found: ${target.path}`);
      const content = update(text(file.content));
      file.content = content;
      file.size = content.length;
      Object.assign(file.handle, { stat: { size: file.size, mtime: file.mtime } });
      return content;
    },
    modifyBinary: async (target: { path: string }, content: ArrayBuffer) => {
      const file = files.get(target.path);
      if (file) {
        file.content = new Uint8Array(content.slice(0));
        file.size = content.byteLength;
        Object.assign(file.handle, { stat: { size: file.size, mtime: file.mtime } });
      }
    },
    create: async (path: string, content: string) => {
      files.set(path, withStat({ path, content, mtime: 0, size: content.length }));
    },
    createBinary: async (path: string, content: ArrayBuffer) => {
      if (files.has(path) || folders.has(path)) throw new Error("File exists");
      const bytes = new Uint8Array(content.slice(0));
      files.set(path, withStat({ path, content: bytes, mtime: 0, size: bytes.byteLength }));
    },
    createFolder: async (path: string) => {
      folders.add(path);
    },
    delete: async (target: { path: string }) => {
      files.delete(target.path);
    },
  };
}

function createPlugin(vault: ReturnType<typeof createVault>) {
  const base = createTestPlugin();
  Object.assign(base.app, {
    vault: Object.assign(vault, { configDir: ".obsidian" }),
    // Resolution deletes through FileManager so the user's trash preference
    // is honoured; the fake records the call instead of deleting directly.
    fileManager: {
      trashFile: async (target: { path: string }) => {
        vault.files.delete(target.path);
        vault.trashed.push(target.path);
      },
    },
    workspace: { getLeavesOfType: () => [], iterateAllLeaves: vi.fn() },
  });
  return base;
}

function vaultFile(path: string, content: FakeFile["content"], mtime: number, size = content.length): FakeFile {
  return { path, content, mtime, size };
}

function createController(vault: ReturnType<typeof createVault>) {
  return new SynchConflictController({ plugin: createPlugin(vault) });
}

function createAppendedConflict() {
  return createVault([vaultFile("note.md", "one\n", 1), vaultFile(copyPath, "one\ncopy\n", 2)]);
}

async function resolvePreview(controller: SynchConflictController, path: string, action: ConflictAction) {
  await controller.resolveConflict(path, action, await controller.previewConflict(path));
}

describe("SynchConflictController resolution", () => {
  for (const [path, action] of [["note.md", "keep-copy"], [copyPath, "keep-original"]] as const) {
    it(`preserves pending editor changes to ${path} during single and bulk resolution`, async () => {
      const vault = createAppendedConflict();
      const plugin = createPlugin(vault);
      const controller = new SynchConflictController({ plugin });
      const preview = await controller.previewConflict(copyPath);
      const view = Object.assign(new TextFileView(new TestLeaf()), {
        file: vault.getAbstractFileByPath(path),
        getViewData: () => "unsaved",
      });
      Object.assign(plugin.app.workspace, {
        iterateAllLeaves: (visit: (leaf: unknown) => void) => visit({ view }),
      });
      for (const snapshot of [preview, await snapshotForBulk(preview)]) {
        await expect(controller.resolveConflict(copyPath, action, snapshot)).rejects.toThrow(t("conflict.unsaved"));
      }
      expect(vault.files.get("note.md")?.content).toBe("one\n");
      expect(vault.trashed).toEqual([]);
    });
  }

  it("preserves an original created after preparing a bulk replacement", async () => {
    const vault = createVault([vaultFile(copyPath, "copy", 2)]);
    const controller = createController(vault);
    const snapshot = await snapshotForBulk(await controller.previewConflict(copyPath));
    await vault.create("note.md", "new edit");
    await expect(controller.resolveConflict(copyPath, "keep-copy", snapshot)).rejects.toThrow("files changed");
    expect(vault.files.get("note.md")?.content).toBe("new edit");
    expect(vault.trashed).toEqual([]);
  });

  for (const [path, action] of [["note.md", "keep-copy"], [copyPath, "keep-original"]] as const) {
    it(`skips bulk ${action} when ${path} changed without changing size or mtime`, async () => {
      const vault = createVault([vaultFile("note.md", "text", 1), vaultFile(copyPath, "copy", 2)]);
      const controller = createController(vault);
      const snapshot = await snapshotForBulk(await controller.previewConflict(copyPath));
      vault.files.get(path)!.content = "edit";
      await expect(controller.resolveConflict(copyPath, action, snapshot)).rejects.toThrow("files changed");
      expect(vault.files.get(path)?.content).toBe("edit");
      expect(vault.trashed).toEqual([]);
    });
  }

  it("applies an unchanged binary copy from a bulk snapshot", async () => {
    const bytes = new Uint8Array([0, 255]);
    const vault = createVault([vaultFile("note.md", "old", 1), vaultFile(copyPath, bytes, 2)]);
    const controller = createController(vault);
    const snapshot = await snapshotForBulk(await controller.previewConflict(copyPath));
    await controller.resolveConflict(copyPath, "keep-copy", snapshot);
    expect(vault.files.get("note.md")?.content).toEqual(bytes);
    expect(vault.trashed).toEqual([copyPath]);
  });

  it("keeps the original and sends only the conflict copy to the trash", async () => {
    const vault = createVault([vaultFile("note.md", "original\n", 1), vaultFile(copyPath, "copy\n", 2)]);
    const controller = createController(vault);

    await resolvePreview(controller, copyPath, "keep-original");

    expect(vault.files.get("note.md")?.content).toBe("original\n");
    expect(vault.files.has(copyPath)).toBe(false);
    expect(vault.trashed).toEqual([copyPath]);
  });

  it("preserves the copy when the original disappears after previewing keep-original", async () => {
    const vault = createVault([vaultFile("note.md", "original\n", 1), vaultFile(copyPath, "copy\n", 2)]);
    const controller = createController(vault);

    const displayed = await controller.previewConflict(copyPath);
    expect(displayed).toMatchObject({
      original: "original\n",
      copy: "copy\n",
      merged: null,
    });
    // Sync deletes the original while the user is deciding in the modal.
    await vault.delete(vault.files.get("note.md")!.handle);

    await expect.soft(
      controller.resolveConflict(copyPath, "keep-original", displayed),
    ).rejects.toThrow();

    expect.soft(vault.files.has("note.md")).toBe(false);
    expect.soft(vault.files.get(copyPath)?.content).toBe("copy\n");
    expect.soft(vault.trashed).toEqual([]);
  });

  it("keeps the copy by overwriting the original and removing the copy", async () => {
    const vault = createVault([vaultFile("note.md", "original\n", 1), vaultFile(copyPath, "copy\n", 2)]);
    const controller = createController(vault);

    await resolvePreview(controller, copyPath, "keep-copy");

    expect(await vault.cachedRead({ path: "note.md" })).toBe("copy\n");
    expect(vault.files.has(copyPath)).toBe(false);
  });

  it("keeps binary conflict copies byte-for-byte", async () => {
    const originalBytes = new Uint8Array([0x00, 0x7f, 0x80]);
    const copyBytes = new Uint8Array([0xff, 0x00, 0x81, 0x42]);
    const vault = createVault([
      vaultFile("image.png", originalBytes, 1),
      vaultFile("image.sync-conflict-20260424-001419.png", copyBytes, 2),
    ]);
    const controller = createController(vault);

    await resolvePreview(controller, "image.sync-conflict-20260424-001419.png", "keep-copy");

    expect(Array.from(vault.files.get("image.png")?.content as Uint8Array))
      .toEqual(Array.from(copyBytes));
    expect(vault.files.has("image.sync-conflict-20260424-001419.png")).toBe(false);
  });

  it("recreates a deleted original when the copy is kept", async () => {
    const vault = createVault([vaultFile(copyPath, "copy\n", 2)]);
    const controller = createController(vault);

    await resolvePreview(controller, copyPath, "keep-copy");

    expect(await vault.cachedRead({ path: "note.md" })).toBe("copy\n");
  });

  it("refuses to merge when the original is not a prefix of the copy", async () => {
    // Without a stored common ancestor there is no way to know which side made
    // which change, so a rewrite must not be reported as a merge.
    const vault = createVault([vaultFile("note.md", "one\n", 1), vaultFile(copyPath, "two\n", 2)]);
    const controller = createController(vault);

    const displayed = await controller.previewConflict(copyPath);
    await expect(controller.resolveConflict(copyPath, "merge", displayed)).rejects.toThrow();

    // Nothing was written and nothing was deleted.
    expect(vault.files.get("note.md")?.content).toBe("one\n");
    expect(vault.files.has(copyPath)).toBe(true);
  });

  it("refuses to merge when the copy rewrote a line, even though the copy is longer", async () => {
    const vault = createVault([
      vaultFile("note.md", "Title\n\nbody\n", 1, 15),
      vaultFile(copyPath, "New title\n\nbody\nmore\n", 2, 24),
    ]);
    const controller = createController(vault);

    const displayed = await controller.previewConflict(copyPath);
    await expect(controller.resolveConflict(copyPath, "merge", displayed)).rejects.toThrow();
    expect(vault.files.get("note.md")?.content).toBe("Title\n\nbody\n");
  });

  it("merges when the copy only appended to the original, losing nothing", async () => {
    const vault = createVault([
      vaultFile("note.md", "Title\n\nbody\n", 1, 15),
      vaultFile(copyPath, "Title\n\nbody\nappended\n", 2, 24),
    ]);
    const controller = createController(vault);

    await resolvePreview(controller, copyPath, "merge");

    expect(vault.files.get("note.md")?.content).toBe("Title\n\nbody\nappended\n");
    expect(vault.files.has(copyPath)).toBe(false);
  });

  it("aborts merge and preserves both files when the original changes during the copy read", async () => {
    const copyContent = "one\nfrom copy\n";
    const concurrentContent = "one\nconcurrent edit\n";
    const vault = createVault([vaultFile("note.md", "one\n", 1), vaultFile(copyPath, copyContent, 2)]);
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    const readBinary = vault.readBinary;
    let concurrentEditApplied = false;
    vi.spyOn(vault, "readBinary").mockImplementation(async (target) => {
      if (target.path === copyPath && !concurrentEditApplied) {
        // The original has already been read. Simulate sync or another plugin
        // editing it at this awaited I/O boundary, without timers or sleeps.
        await vault.modify(vault.files.get("note.md")!.handle, concurrentContent);
        concurrentEditApplied = true;
      }
      return await readBinary(target);
    });
    await expect.soft(
      controller.resolveConflict(copyPath, "merge", displayed),
    ).rejects.toThrow();

    expect(concurrentEditApplied).toBe(true);
    expect.soft(vault.files.get("note.md")?.content).toBe(concurrentContent);
    expect.soft(vault.files.get(copyPath)?.content).toBe(copyContent);
    expect.soft(vault.trashed).toEqual([]);
  });

  it("checks the original inside the atomic merge update, not before it", async () => {
    const vault = createAppendedConflict();
    const process = vault.process;
    const processSpy = vi.spyOn(vault, "process").mockImplementation(async (target, update) => {
      // An edit lands after any preflight checks but before process acquires
      // the original's current content and invokes the update callback.
      await vault.modify(target, "one\nconcurrent\n");
      return await process(target, update);
    });
    const controller = createController(vault);

    const displayed = await controller.previewConflict(copyPath);
    await expect(controller.resolveConflict(copyPath, "merge", displayed)).rejects.toThrow();

    expect(processSpy).toHaveBeenCalledOnce();
    expect(vault.files.get("note.md")?.content).toBe("one\nconcurrent\n");
    expect(vault.files.get(copyPath)?.content).toBe("one\ncopy\n");
    expect(vault.trashed).toEqual([]);
  });

  it.each(["original", "copy"] as const)(
    "aborts without writing or deleting when the %s differs from the displayed preview",
    async (side) => {
      const vault = createAppendedConflict();
      const processSpy = vi.spyOn(vault, "process");
      const controller = createController(vault);
      const displayed = await controller.previewConflict(copyPath);
      const changedPath = side === "original" ? "note.md" : copyPath;
      // Both updated pairs remain mergeable: re-computing from the latest
      // contents alone must not silently accept a diff the user never saw.
      const changedContent = side === "original" ? "" : "one\ncopy\nnew edit\n";
      await vault.modify(vault.files.get(changedPath)!.handle, changedContent);

      await expect(controller.resolveConflict(copyPath, "merge", displayed))
        .rejects.toThrow("The files changed");

      expect(processSpy).not.toHaveBeenCalled();
      expect(vault.files.get("note.md")?.content).toBe(side === "original" ? "" : "one\n");
      expect(vault.files.get(copyPath)?.content).toBe(side === "copy" ? changedContent : "one\ncopy\n");
      expect(vault.trashed).toEqual([]);
    },
  );

  it("rejects merging without a displayed preview", async () => {
    const vault = createAppendedConflict();
    const controller = createController(vault);

    await expect(controller.resolveConflict(copyPath, "merge", undefined as unknown as ConflictPreview))
      .rejects.toThrow("Open the conflict comparison");
    expect(vault.files.get("note.md")?.content).toBe("one\n");
    expect(vault.files.has(copyPath)).toBe(true);
    expect(vault.trashed).toEqual([]);
  });

  it("preserves the copy if the merge write fails", async () => {
    const vault = createAppendedConflict();
    vi.spyOn(vault, "process").mockRejectedValue(new Error("Write failed"));
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);

    await expect(controller.resolveConflict(copyPath, "merge", displayed))
      .rejects.toThrow("Write failed");
    expect(vault.files.get("note.md")?.content).toBe("one\n");
    expect(vault.files.get(copyPath)?.content).toBe("one\ncopy\n");
    expect(vault.trashed).toEqual([]);
  });

  it("waits for the merge write and revalidates both files before deleting", async () => {
    const vault = createAppendedConflict();
    const started = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    const process = vault.process;
    const processSpy = vi.spyOn(vault, "process").mockImplementation(async (target, update) => {
      started.resolve();
      await write.promise;
      return await process(target, update);
    });
    const readSpy = vi.spyOn(vault, "readBinary");
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    if (displayed.merged === null) throw new Error("Expected a merge preview");
    readSpy.mockClear();

    const resolution = controller.resolveConflict(copyPath, "merge", displayed);
    await started.promise;
    expect(processSpy).toHaveBeenCalledOnce();
    expect(vault.files.has(copyPath)).toBe(true);
    expect(vault.trashed).toEqual([]);
    write.resolve();
    await resolution;

    expect(readSpy).toHaveBeenCalledTimes(4);
    expect(vault.files.get("note.md")?.content).toBe(displayed.merged);
    expect(vault.files.has(copyPath)).toBe(false);
    expect(vault.trashed).toEqual([copyPath]);
  });

  it("rejects a path that is not a conflict copy", async () => {
    const vault = createVault([vaultFile("note.md", "x\n", 1)]);
    const controller = createController(vault);

    await expect(controller.previewConflict("note.md")).rejects.toThrow();
    expect(vault.files.get("note.md")?.content).toBe("x\n");
  });
});

describe("SynchConflictController preview", () => {
  it("reports a mergeable pair when the copy only appended", async () => {
    const vault = createVault([vaultFile("note.md", "a\nb\n", 1), vaultFile(copyPath, "a\nb\nc\n", 2)]);
    const controller = createController(vault);

    const preview = await controller.previewConflict(copyPath);

    expect(preview).not.toBeNull();
    expect(preview?.merged).toBe("a\nb\nc\n");
  });

  it("reports no merge for edits that rewrite existing lines", async () => {
    const vault = createVault([vaultFile("note.md", "one\n", 1), vaultFile(copyPath, "two\n", 2)]);
    const controller = createController(vault);

    const preview = await controller.previewConflict(copyPath);

    expect(preview?.merged).toBeNull();
  });

  it("captures binary bytes without offering a text merge", async () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
    const vault = createVault([
      vaultFile("image.png", bytes, 1, 4),
      vaultFile("image.sync-conflict-20260424-001419.png", bytes, 2, 4),
    ]);
    const controller = createController(vault);

    expect(
      await controller.previewConflict("image.sync-conflict-20260424-001419.png"),
    ).toMatchObject({ original: null, copy: null, merged: null, copyFile: { bytes } });
  });
});

describe("SynchConflictController listing", () => {
  it("hides a conflict for this session only", async () => {
    const vault = createVault([vaultFile("note.md", "a\n", 1), vaultFile(copyPath, "b\n", 2)]);
    const controller = createController(vault);

    expect(await controller.listConflicts()).toHaveLength(1);
    controller.hideConflict(copyPath);
    expect(await controller.listConflicts()).toHaveLength(0);
    // Dismissal affects the list. Explicitly opening the file still allows comparison.
    expect((await controller.previewConflict(copyPath)).copy).toBe("b\n");
    expect(vault.files.has(copyPath)).toBe(true);
  });

  it("tracks conflict count with debounced path-filtered rescans and emits changes", async () => {
    vi.useFakeTimers();
    try {
      const vault = createVault([vaultFile("note.md", "a\n", 1)]);
      const counts: number[] = [];
      const controller = new SynchConflictController({
        plugin: createPlugin(vault),
        onConflictCountChange: (count) => counts.push(count),
      });
      const scans = vi.spyOn(vault, "getFiles");

      expect(controller.refreshConflictCount()).toBe(0);
      expect(counts).toEqual([]);
      scans.mockClear();

      // Unrelated note edits must not scan the vault.
      controller.queueCountRefresh(["other.md"]);
      await vi.advanceTimersByTimeAsync(150);
      expect(scans).not.toHaveBeenCalled();

      // Adding a conflict copy triggers a debounced single rescan.
      await vault.create(copyPath, "b\n");
      for (let i = 0; i < 5; i++) {
        controller.queueCountRefresh([copyPath]);
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(scans).toHaveBeenCalledOnce();
      expect(controller.getConflictCount()).toBe(1);
      expect(counts).toEqual([1]);

      // Hiding immediately updates the count and emits the change.
      controller.hideConflict(copyPath);
      expect(controller.getConflictCount()).toBe(0);
      expect(counts).toEqual([1, 0]);

      // Pending timers are cleared on stop.
      scans.mockClear();
      controller.queueCountRefresh(undefined);
      controller.stop();
      await vi.advanceTimersByTimeAsync(150);
      expect(scans).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SynchConflictController pane", () => {
  function createPaneController(existingLeaves: Array<{ id: string }>) {
    const createdLeaf = { id: "created", setViewState: vi.fn(async () => undefined) };
    const workspace = {
      getLeavesOfType: vi.fn(() => existingLeaves),
      getRightLeaf: vi.fn(() => createdLeaf),
      revealLeaf: vi.fn(async () => undefined),
    };
    const plugin = { app: { workspace } } as unknown as Plugin;
    const controller = new SynchConflictController({ plugin });
    return { controller, workspace, createdLeaf };
  }

  it("reveals the existing leaf instead of creating another", async () => {
    const existing = { id: "existing" };
    const { controller, workspace } = createPaneController([existing]);

    await controller.openPane();

    expect(workspace.getRightLeaf).not.toHaveBeenCalled();
    expect(workspace.revealLeaf).toHaveBeenCalledWith(existing);
  });

  it("creates the view in a right sidebar leaf when none exists", async () => {
    const { controller, workspace, createdLeaf } = createPaneController([]);

    await controller.openPane();

    expect(workspace.getRightLeaf).toHaveBeenCalledWith(false);
    expect(createdLeaf.setViewState).toHaveBeenCalledWith({
      type: "synch-conflict-view",
      active: true,
    });
    expect(workspace.revealLeaf).toHaveBeenCalledWith(createdLeaf);
  });
});

describe("reviewed conflict snapshots", () => {
  const actions: ConflictAction[] = ["keep-original", "keep-copy", "merge"];

  it.each(actions)("passes the preview through the real plugin controller for %s", async (action) => {
    const vault = createAppendedConflict();
    const facade: ConflictViewController = new SynchPluginController({
      plugin: createPlugin(vault), refreshUi: vi.fn(),
    });
    const displayed = await facade.previewConflict(copyPath);
    await facade.resolveConflict(copyPath, action, displayed);
    expect(await vault.cachedRead({ path: "note.md" }))
      .toBe(action === "keep-original" ? "one\n" : "one\ncopy\n");
    expect(vault.trashed).toEqual([copyPath]);
  });

  it.each(actions.flatMap((action) => ["note.md", copyPath].map((path) => ({ action, path }))))(
    "rejects $action if $path changed, even with unchanged size and mtime", async ({ action, path }) => {
      const vault = createAppendedConflict();
      const controller = createController(vault);
      const displayed = await controller.previewConflict(copyPath);
      const changed = (vault.files.get(path)!.content as string).replace("one", "new");
      await vault.modify({ path }, changed);
      await expect(controller.resolveConflict(copyPath, action, displayed)).rejects.toThrow("files changed");
      expect(vault.files.get(path)?.content).toBe(changed);
      expect(vault.trashed).toEqual([]);
    },
  );

  it.each(["keep-original", "keep-copy"] as const)("validates binary snapshots for %s", async (action) => {
    const vault = createVault([
      vaultFile("note.md", new Uint8Array([0xff, 1]), 1),
      vaultFile(copyPath, new Uint8Array([0xff, 2]), 2),
    ]);
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    const changedPath = action === "keep-copy" ? "note.md" : copyPath;
    await vault.modifyBinary({ path: changedPath }, new Uint8Array([0xff, 3]).buffer);
    await expect(controller.resolveConflict(copyPath, action, displayed)).rejects.toThrow("files changed");
    expect(Array.from(vault.files.get(changedPath)!.content as Uint8Array)).toEqual([0xff, 3]);
    expect(vault.trashed).toEqual([]);
  });

  it("does not overwrite an original created while a missing-original preview is open", async () => {
    const vault = createAppendedConflict();
    await vault.delete({ path: "note.md" });
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    expect(displayed.originalFile).toBeNull();
    await vault.create("note.md", "new file\n");
    await expect(controller.resolveConflict(copyPath, "keep-copy", displayed)).rejects.toThrow("files changed");
    expect(vault.files.get("note.md")?.content).toBe("new file\n");
    expect(vault.trashed).toEqual([]);
  });

  it("checks the original inside the atomic keep-copy update", async () => {
    const vault = createAppendedConflict();
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    const process = vault.process;
    vi.spyOn(vault, "process").mockImplementation(async (target, update) => {
      await vault.modify(target, "new\n");
      return await process(target, update);
    });
    await expect(controller.resolveConflict(copyPath, "keep-copy", displayed)).rejects.toThrow("files changed");
    expect(vault.files.get("note.md")?.content).toBe("new\n");
    expect(vault.trashed).toEqual([]);
  });

  it.each(["keep-copy", "merge"] as const)("preserves copy edits made during the %s write", async (action) => {
    const vault = createAppendedConflict();
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    const process = vault.process;
    vi.spyOn(vault, "process").mockImplementation(async (target, update) => {
      const result = await process(target, update);
      await vault.modify({ path: copyPath }, "one\ncopy\nnew edit\n");
      return result;
    });
    await expect(controller.resolveConflict(copyPath, action, displayed)).rejects.toThrow("files changed");
    expect(vault.files.get(copyPath)?.content).toBe("one\ncopy\nnew edit\n");
    expect(vault.trashed).toEqual([]);
  });

  it("does not use a comparison for a different conflict copy", async () => {
    const vault = createAppendedConflict();
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    const other = "note.sync-conflict-20260424-001419-2.md";
    await vault.create(other, "unreviewed\n");
    await expect(controller.resolveConflict(other, "keep-original", displayed)).rejects.toThrow("files changed");
    expect(vault.trashed).toEqual([]);
  });

  it("retains UTF-8 BOMs and CRLF when keeping a text copy", async () => {
    const vault = createAppendedConflict();
    const controller = createController(vault);
    const content = "\uFEFFone\r\ncopy\r\n";
    await vault.modify({ path: "note.md" }, "\uFEFFone\r\n");
    await vault.modify({ path: copyPath }, content);
    await resolvePreview(controller, copyPath, "keep-copy");
    expect(await vault.readBinary({ path: "note.md" })).toEqual(new TextEncoder().encode(content).buffer);
  });

  it("lists a large vault once without reading contents or rescanning for a preview", async () => {
    const files = Array.from({ length: 10000 }, (_, index) => ({
      path: `note-${index}.md`, content: "one\n", mtime: 1, size: 4,
    }));
    const copies = Array.from({ length: 100 }, (_, index) => ({
      path: `note-${index}.sync-conflict-20260424-001419.md`, content: "one\ncopy\n", mtime: 2, size: 9,
    }));
    const vault = createVault([...files, ...copies]);
    const scans = vi.spyOn(vault, "getFiles");
    const reads = vi.spyOn(vault, "readBinary");
    const controller = createController(vault);
    const view = new SynchConflictView({} as WorkspaceLeaf, controller);
    vi.spyOn(view as unknown as { render(): void }, "render").mockImplementation(() => {});
    await view.refresh();
    expect(scans).toHaveBeenCalledOnce();
    expect(reads).not.toHaveBeenCalled();
    await controller.previewConflict(copies[0]!.path);
    expect(scans).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("writes custom per-hunk merged text and trashes the copy when snapshots match", async () => {
    const vault = createVault([
      vaultFile("note.md", "header\noriginal line\nfooter\n", 1),
      vaultFile(copyPath, "header\ncopy line\nfooter\n", 2),
    ]);
    const controller = createController(vault);
    const displayed = await controller.previewConflict(copyPath);
    expect(displayed.merged).toBeNull();

    const mergedText = "header\noriginal line\ncopy line\nfooter\n";
    await controller.resolveConflict(copyPath, { type: "merge-custom", mergedText }, displayed);

    expect(vault.files.get("note.md")?.content).toBe(mergedText);
    expect(vault.files.has(copyPath)).toBe(false);
    expect(vault.trashed).toEqual([copyPath]);
  });

  it.each(["note.md", copyPath] as const)(
    "rejects custom merge and preserves both files if %s changed after previewConflict",
    async (changedPath) => {
      const vault = createVault([
        vaultFile("note.md", "header\noriginal\n", 1),
        vaultFile(copyPath, "header\ncopy\n", 2),
      ]);
      const controller = createController(vault);
      const displayed = await controller.previewConflict(copyPath);

      await vault.modify({ path: changedPath }, "header\nconcurrent edit\n");

      await expect(
        controller.resolveConflict(copyPath, { type: "merge-custom", mergedText: "header\nmerged\n" }, displayed),
      ).rejects.toThrow("files changed");

      expect(vault.files.get(changedPath)?.content).toBe("header\nconcurrent edit\n");
      expect(vault.files.has(copyPath)).toBe(true);
      expect(vault.trashed).toEqual([]);
    },
  );

  it("tracks live conflict count across refresh, hide, and resolve", async () => {
    const vault = createVault([
      vaultFile("note.md", "orig\n", 1),
      vaultFile(copyPath, "copy\n", 2),
      vaultFile("other.md", "orig2\n", 1),
      vaultFile("other.sync-conflict-20260424-001420.md", "copy2\n", 2),
    ]);
    const onCountChange = vi.fn();
    const controller = new SynchConflictController({
      plugin: createPlugin(vault),
      onConflictCountChange: onCountChange,
    });

    expect(controller.refreshConflictCount()).toBe(2);
    expect(controller.getConflictCount()).toBe(2);
    expect(onCountChange).toHaveBeenCalledTimes(1);

    controller.hideConflict("other.sync-conflict-20260424-001420.md");
    expect(controller.getConflictCount()).toBe(1);
    expect(onCountChange).toHaveBeenCalledTimes(2);

    await resolvePreview(controller, copyPath, "keep-original");
    expect(controller.getConflictCount()).toBe(0);
    expect(onCountChange).toHaveBeenCalledTimes(3);
  });
});
