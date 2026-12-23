import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { App } from "obsidian";

import { t } from "../../i18n";
import type { SynchDeletedFile, SynchDeletedFilesPage } from "../contracts";
import {
  buildFolderTree,
  DeletedFilesModal,
  FolderSelectionModal,
  findCoveringParent,
  IgnorePatternsModal,
  parsePatternLines,
} from "../../ui/settings/modals";
import {
  findButton,
  findLatestButton,
  getButtonComponents,
  getCreatedElements,
  getCreatedElementTexts,
  getNotices,
  getSettingDescriptions,
  getSettingNames,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";

afterEach(() => {
  resetObsidianMocks();
});

const sortByDepthAsc = (folders: string[]): string[] =>
  [...folders].sort((left, right) => left.length - right.length);

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("findCoveringParent", () => {
  it("returns null when no other folder covers the input", () => {
    expect(findCoveringParent("Foo", sortByDepthAsc(["Bar", "Baz"]))).toBeNull();
  });

  it("returns the covering ancestor when one is selected", () => {
    expect(findCoveringParent("Foo/Bar", sortByDepthAsc(["Foo"]))).toBe("Foo");
  });

  it("does not treat a folder as its own parent", () => {
    expect(findCoveringParent("Foo", sortByDepthAsc(["Foo"]))).toBeNull();
  });

  it("does not treat lookalike siblings as ancestors", () => {
    expect(findCoveringParent("Foobar", sortByDepthAsc(["Foo"]))).toBeNull();
  });

  it("finds the ancestor across multiple selected entries", () => {
    expect(findCoveringParent("Foo/Sub/Deep", sortByDepthAsc(["Bar", "Foo", "Baz"]))).toBe("Foo");
  });

  it("returns the topmost ancestor when several ancestors are selected", () => {
    expect(findCoveringParent("Foo/Bar/Baz", sortByDepthAsc(["Foo/Bar", "Foo"]))).toBe("Foo");
  });

  it("returns the ancestor even when the input itself is selected", () => {
    expect(findCoveringParent("Foo/Bar", sortByDepthAsc(["Foo", "Foo/Bar"]))).toBe("Foo");
  });
});

describe("buildFolderTree", () => {
  it("builds a sorted nested hierarchy from flat folder paths", () => {
    const roots = buildFolderTree([
      "Projects/Alpha/Assets",
      "Archive",
      "Projects",
      "Projects/Alpha",
      "Projects/Beta",
    ]);

    expect(roots.map((n) => n.path)).toEqual(["Archive", "Projects"]);
    expect(roots[1]!.children.map((n) => n.path)).toEqual(["Projects/Alpha", "Projects/Beta"]);
    expect(roots[1]!.children[0]!.children.map((n) => n.path)).toEqual(["Projects/Alpha/Assets"]);
    expect(roots[1]!.children[0]!.children[0]!.depth).toBe(2);
  });
});

describe("DeletedFilesModal", () => {
  beforeEach(resetObsidianMocks);

  function createDeletedFile(
    id: string,
    path: string,
    deletedAt = 1_700_000_000_000,
  ): SynchDeletedFile {
    return {
      entryId: id,
      path,
      deletedAt,
      revision: 1,
    };
  }

  it("keeps loaded rows visible and updates Load more in place while loading another page", async () => {
    const file1 = createDeletedFile("entry-1", "Projects/Roadmap.md");
    const file2 = createDeletedFile("entry-2", "Journal/2026-12-15.md");
    const file3 = createDeletedFile("entry-3", "Notes/Draft.md");
    const cursor = { deletedAt: file2.deletedAt, entryId: file2.entryId };

    let resolvePage2!: (page: SynchDeletedFilesPage) => void;
    const listDeletedFiles = vi
      .fn<() => Promise<SynchDeletedFilesPage>>()
      .mockResolvedValueOnce({
        files: [file1, file2],
        hasMore: true,
        nextBefore: cursor,
      })
      .mockImplementationOnce(
        () =>
          new Promise<SynchDeletedFilesPage>((resolve) => {
            resolvePage2 = resolve;
          }),
      );

    const modal = new DeletedFilesModal(new App(), {
      listDeletedFiles,
      previewDeletedFile: vi.fn(),
      restoreDeletedFiles: vi.fn(),
      purgeDeletedFiles: vi.fn(),
    });
    const contentEmptySpy = vi.spyOn(modal.contentEl, "empty");

    modal.open();
    await tick();

    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(getSettingNames()).toContain(file1.path);
    expect(getSettingNames()).toContain(file2.path);

    const listEl = modal["listEl"];
    const listEmptySpy = vi.spyOn(listEl, "empty");
    const loadMoreButton = findLatestButton(t("loadMore"))!;
    expect(loadMoreButton).toBeDefined();
    expect(loadMoreButton.disabled).toBe(false);

    const pendingLoadMore = loadMoreButton.click();
    expect(loadMoreButton.text).toBe(t("loading"));
    expect(loadMoreButton.disabled).toBe(true);
    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();

    // Duplicate click while loading more is ignored.
    await loadMoreButton.click();
    expect(listDeletedFiles).toHaveBeenCalledTimes(2);

    resolvePage2({
      files: [file3],
      hasMore: false,
      nextBefore: null,
    });
    await pendingLoadMore;

    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();
    expect(getSettingNames()).toContain(file3.path);
    expect(modal["loadMoreButton"]).toBeNull();
  });

  it("updates row toggles, Select all, preview state, and footer counts in place without emptying contentEl", async () => {
    const file1 = createDeletedFile("entry-1", "Projects/Roadmap.md");
    const file2 = createDeletedFile("entry-2", "Journal/2026-12-15.md");

    let resolvePreview!: (preview: {
      status: "text";
      path: string;
      reason: "auto";
      capturedAt: number;
      text: string;
    }) => void;
    const previewDeletedFile = vi.fn(
      () =>
        new Promise<{
          status: "text";
          path: string;
          reason: "auto";
          capturedAt: number;
          text: string;
        }>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const modal = new DeletedFilesModal(new App(), {
      listDeletedFiles: vi.fn(async () => ({
        files: [file1, file2],
        hasMore: false,
        nextBefore: null,
      })),
      previewDeletedFile,
      restoreDeletedFiles: vi.fn(),
      purgeDeletedFiles: vi.fn(),
    });
    const contentEmptySpy = vi.spyOn(modal.contentEl, "empty");

    modal.open();
    await tick();

    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    const listEmptySpy = vi.spyOn(modal["listEl"], "empty");

    // Toggles: [selectAll, file1, file2]
    const [selectAllToggle, file1Toggle, file2Toggle] = getToggleComponents();
    expect(selectAllToggle?.value).toBe(false);
    expect(file1Toggle?.value).toBe(false);
    expect(file2Toggle?.value).toBe(false);

    const restoreButton = findLatestButton(t("deleted.restoreSelected"))!;
    const purgeButton = findLatestButton(t("deleted.purgeSelected"))!;
    expect(restoreButton.disabled).toBe(true);
    expect(purgeButton.disabled).toBe(true);

    // Toggle individual row
    await file1Toggle!.change(true);
    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();
    expect(selectAllToggle!.value).toBe(false);
    expect(restoreButton.text).toBe(t("deleted.restoreSelectedCount", { count: 1 }));
    expect(purgeButton.text).toBe(t("deleted.purgeSelectedCount", { count: 1 }));
    expect(restoreButton.disabled).toBe(false);
    expect(purgeButton.disabled).toBe(false);

    // Toggle Select all
    await selectAllToggle!.change(true);
    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();
    expect(file1Toggle!.value).toBe(true);
    expect(file2Toggle!.value).toBe(true);
    expect(restoreButton.text).toBe(t("deleted.restoreSelectedCount", { count: 2 }));
    expect(purgeButton.text).toBe(t("deleted.purgeSelectedCount", { count: 2 }));

    // Preview updates only that row's button in place
    const previewButtons = getButtonComponents().filter((btn) => btn.text === t("preview"));
    expect(previewButtons).toHaveLength(2);
    const [firstPreview, secondPreview] = previewButtons;

    const pendingPreview = firstPreview!.click();
    expect(firstPreview!.text).toBe(t("preview.loading"));
    expect(firstPreview!.disabled).toBe(true);
    expect(secondPreview!.text).toBe(t("preview"));
    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();

    // Concurrent preview on another row is blocked
    await secondPreview!.click();
    expect(previewDeletedFile).toHaveBeenCalledTimes(1);

    resolvePreview({
      status: "text",
      path: file1.path,
      reason: "auto",
      capturedAt: file1.deletedAt,
      text: "restored content",
    });
    await pendingPreview;

    expect(firstPreview!.text).toBe(t("preview"));
    expect(firstPreview!.disabled).toBe(false);
    expect(contentEmptySpy).toHaveBeenCalledTimes(1);
    expect(listEmptySpy).not.toHaveBeenCalled();
    expect(getCreatedElementTexts()).not.toContain(t("deleted.empty"));
  });

  it("shows error in header and keeps rows when loading more fails", async () => {
    const file1 = createDeletedFile("entry-1", "Projects/Roadmap.md");
    const cursor = { deletedAt: file1.deletedAt, entryId: file1.entryId };
    const listDeletedFiles = vi
      .fn<() => Promise<SynchDeletedFilesPage>>()
      .mockResolvedValueOnce({
        files: [file1],
        hasMore: true,
        nextBefore: cursor,
      })
      .mockRejectedValueOnce(new Error("network timeout"));

    const modal = new DeletedFilesModal(new App(), {
      listDeletedFiles,
      previewDeletedFile: vi.fn(),
      restoreDeletedFiles: vi.fn(),
      purgeDeletedFiles: vi.fn(),
    });

    modal.open();
    await tick();

    const listEmptySpy = vi.spyOn(modal["listEl"], "empty");
    const loadMoreButton = findLatestButton(t("loadMore"))!;
    await loadMoreButton.click();

    expect(listEmptySpy).not.toHaveBeenCalled();
    expect(loadMoreButton.text).toBe(t("loadMore"));
    expect(loadMoreButton.disabled).toBe(false);
    expect((modal["errorEl"] as unknown as { text: string }).text).toBe("network timeout");
    expect(getNotices()).toHaveLength(0);
  });
});

describe("FolderSelectionModal", () => {
  beforeEach(resetObsidianMocks);

  const labels = {
    header: "Excluded folders",
    selectHint: "Select folders",
    availableEmpty: "No folders",
    inherited: (parent: string) => `Inherited from ${parent}`,
  };

  it("updates selection in place without emptying contentEl on toggle", async () => {
    const onSubmit = vi.fn(async () => {});
    const modal = new FolderSelectionModal(new App(), {
      availableFolders: ["Projects", "Projects/Alpha", "Notes"],
      initialSelection: [],
      labels,
      onSubmit,
    });
    const emptySpy = vi.spyOn(modal.contentEl, "empty");

    modal.open();
    expect(emptySpy).toHaveBeenCalledTimes(1);

    const toggles = getToggleComponents();
    // Sorted order: Notes, Projects, Projects/Alpha
    expect(toggles).toHaveLength(3);

    // Toggle "Projects" on — should inherit to "Projects/Alpha" without re-rendering modal
    await toggles[1]!.change(true);
    expect(emptySpy).toHaveBeenCalledTimes(1);
    expect(toggles[2]!.value).toBe(true);
    expect(toggles[2]!.disabled).toBe(true);

    const doneBtn = findButton("Done");
    await doneBtn?.click();
    expect(onSubmit).toHaveBeenCalledWith(["Projects"]);
  });

  it.each([
    {
      name: "excluded folders",
      availableFolders: ["Projects", "Projects/Alpha", "Notes"],
      parentFolder: "Projects",
      siblingFolder: "Notes",
      // Sorted order: Notes (0), Projects (1), Projects/Alpha (2)
      parentIdx: 1,
      childIdx: 2,
      siblingIdx: 0,
      modalLabels: {
        header: t("excluded.header"),
        selectHint: t("excluded.selectHint"),
        availableEmpty: t("excluded.availableEmpty"),
        inherited: (parent: string) => t("excluded.inherited", { parent }),
      },
    },
    {
      name: "hidden folders",
      availableFolders: [".config", ".config/sub", ".git"],
      parentFolder: ".config",
      siblingFolder: ".git",
      // Sorted order: .config (0), .config/sub (1), .git (2)
      parentIdx: 0,
      childIdx: 1,
      siblingIdx: 2,
      modalLabels: {
        header: t("hiddenFolders.header"),
        selectHint: t("hiddenFolders.selectHint"),
        availableEmpty: t("hiddenFolders.availableEmpty"),
        inherited: (parent: string) => t("hiddenFolders.inherited", { parent }),
      },
    },
  ])(
    "updates inherited child rows in place for $name without emptying contentEl",
    async ({
      availableFolders,
      parentFolder,
      siblingFolder,
      parentIdx,
      childIdx,
      siblingIdx,
      modalLabels,
    }) => {
      const onSubmit = vi.fn(async () => {});
      const modal = new FolderSelectionModal(new App(), {
        availableFolders: [...availableFolders],
        initialSelection: [],
        labels: modalLabels,
        onSubmit,
      });
      const contentEmptySpy = vi.spyOn(modal.contentEl, "empty");

      modal.open();
      expect(contentEmptySpy).toHaveBeenCalledTimes(1);

      const toggles = getToggleComponents();
      const parentToggle = toggles[parentIdx]!;
      const childToggle = toggles[childIdx]!;
      const siblingToggle = toggles[siblingIdx]!;
      expect(parentToggle.value).toBe(false);
      expect(childToggle.value).toBe(false);
      expect(childToggle.disabled).toBe(false);
      expect(siblingToggle.value).toBe(false);

      // Selecting child first, then selecting parent should mark child inherited in place.
      await childToggle.change(true);
      expect(contentEmptySpy).toHaveBeenCalledTimes(1);
      expect(childToggle.value).toBe(true);

      await parentToggle.change(true);
      expect(contentEmptySpy).toHaveBeenCalledTimes(1);
      expect(parentToggle.value).toBe(true);
      expect(childToggle.value).toBe(true);
      expect(childToggle.disabled).toBe(true);
      expect(getSettingDescriptions()).toContain(modalLabels.inherited(parentFolder));

      // Unselecting parent clears child's inherited state and description in place.
      await parentToggle.change(false);
      expect(contentEmptySpy).toHaveBeenCalledTimes(1);
      expect(parentToggle.value).toBe(false);
      expect(childToggle.value).toBe(false);
      expect(childToggle.disabled).toBe(false);
      expect(getSettingDescriptions()).not.toContain(modalLabels.inherited(parentFolder));

      // Selecting sibling and submitting reports only the selected folder.
      await siblingToggle.change(true);
      await findLatestButton(t("done"))!.click();
      expect(onSubmit).toHaveBeenCalledWith([siblingFolder]);
    },
  );

  it("filters rows via live search and reveals empty state when no folders match", async () => {
    const modal = new FolderSelectionModal(new App(), {
      availableFolders: ["Projects", "Projects/Alpha", "Notes"],
      initialSelection: [],
      labels,
      onSubmit: async () => {},
    });

    modal.open();
    const searchInput = getTextComponents()[0]!;
    await searchInput.change("alpha");

    const rows = getCreatedElements().filter((el) => el.classes.includes("synch-folder-row"));
    const notesRow = rows.find((el) => el.attributes["data-folder-path"] === "Notes")!;
    const projectsRow = rows.find((el) => el.attributes["data-folder-path"] === "Projects")!;
    const alphaRow = rows.find((el) => el.attributes["data-folder-path"] === "Projects/Alpha")!;

    expect(notesRow.classes).toContain("is-hidden");
    expect(projectsRow.classes).not.toContain("is-hidden");
    expect(alphaRow.classes).not.toContain("is-hidden");

    await searchInput.change("does-not-exist");
    const emptyEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-folder-empty-search"),
    )!;
    expect(emptyEl.classes).not.toContain("is-hidden");
  });
});

describe("parsePatternLines and IgnorePatternsModal", () => {
  it("validates pattern lines and reports 1-based line numbers for invalid syntax", () => {
    const valid = parsePatternLines("*.tmp\n\nexports/**\n");
    expect(valid.errors).toEqual([]);
    expect(valid.patterns).toEqual(["*.tmp", "exports/**"]);

    const invalid = parsePatternLines("*.tmp\nfoo**bar\n");
    expect(invalid.errors).toHaveLength(1);
    expect(invalid.errors[0]!.line).toBe(2);
    expect(invalid.patterns).toEqual(["*.tmp"]);
  });

  it("disables Done on invalid pattern syntax and shows live preview of matched files", async () => {
    const onSubmit = vi.fn(async () => {});
    const modal = new IgnorePatternsModal(new App(), {
      initialPatterns: ["*.tmp"],
      vaultFilePaths: ["notes/a.md", "notes/draft.tmp", "exports/report.pdf"],
      onSubmit,
    });

    modal.open();
    const doneBtn = findButton("Done")!;
    expect(doneBtn.disabled).toBe(false);

    const countEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-ignore-patterns-count"),
    )!;
    expect(countEl.text).toContain("1 matching vault file");

    // Enter invalid pattern -> disables Done and shows error
    const textarea = getTextComponents()[0]!;
    await textarea.change("*.tmp\n../escape");
    expect(doneBtn.disabled).toBe(true);
    const errorEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-ignore-patterns-error"),
    )!;
    expect(errorEl.classes).not.toContain("is-hidden");
    expect(errorEl.text).toContain("Line 2:");

    // Fix pattern -> enables Done, updates preview to 2 files, and submits
    await textarea.change("*.tmp\nexports/**");
    expect(doneBtn.disabled).toBe(false);
    const updatedErrorEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-ignore-patterns-error"),
    )!;
    const updatedCountEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-ignore-patterns-count"),
    )!;
    expect(updatedErrorEl.classes).toContain("is-hidden");
    expect(updatedCountEl.text).toContain("2 matching vault files");

    await doneBtn.click();
    expect(onSubmit).toHaveBeenCalledWith(["*.tmp", "exports/**"]);
  });
});
