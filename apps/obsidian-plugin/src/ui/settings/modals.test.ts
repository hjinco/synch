import { afterEach, describe, expect, it, vi } from "bun:test";
import { App } from "obsidian";

import {
  buildFolderTree,
  FolderSelectionModal,
  findCoveringParent,
  IgnorePatternsModal,
  parsePatternLines,
} from "../../ui/settings/modals";
import {
  findButton,
  getCreatedElements,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";

afterEach(() => {
  resetObsidianMocks();
});

const sortByDepthAsc = (folders: string[]): string[] =>
  [...folders].sort((left, right) => left.length - right.length);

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
    expect(
      findCoveringParent("Foo/Sub/Deep", sortByDepthAsc(["Bar", "Foo", "Baz"])),
    ).toBe("Foo");
  });

  it("returns the topmost ancestor when several ancestors are selected", () => {
    expect(
      findCoveringParent("Foo/Bar/Baz", sortByDepthAsc(["Foo/Bar", "Foo"])),
    ).toBe("Foo");
  });

  it("returns the ancestor even when the input itself is selected", () => {
    expect(
      findCoveringParent("Foo/Bar", sortByDepthAsc(["Foo", "Foo/Bar"])),
    ).toBe("Foo");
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
    expect(roots[1]!.children.map((n) => n.path)).toEqual([
      "Projects/Alpha",
      "Projects/Beta",
    ]);
    expect(roots[1]!.children[0]!.children.map((n) => n.path)).toEqual([
      "Projects/Alpha/Assets",
    ]);
    expect(roots[1]!.children[0]!.children[0]!.depth).toBe(2);
  });
});

describe("FolderSelectionModal", () => {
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

    const rows = getCreatedElements().filter((el) =>
      el.classes.includes("synch-folder-row"),
    );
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
