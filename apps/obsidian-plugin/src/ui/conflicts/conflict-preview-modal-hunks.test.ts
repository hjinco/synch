/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { App } from "obsidian";

import { buttonTexts, findButton, resetObsidianMocks } from "../../test-stubs/obsidian";
import { ConflictPreviewModal } from "./conflict-preview-modal";
import type { SynchConflictFile } from "../contracts";
import type { ConflictAction } from "./conflict-files";
import type { ConflictPreview } from "./conflict-preview";

const conflict: SynchConflictFile = {
  originalPath: "Projects/Roadmap.md",
  copyPath: "Projects/Roadmap.sync-conflict-20261220.md",
  originalExists: true,
  originalSize: 100,
  copySize: 110,
  modifiedAt: 2,
};

function createDivergentPreview(): ConflictPreview {
  const original = "# Roadmap\nPolling 15s\nMiddle\n- [ ] Shortcuts\n";
  const copy = "# Roadmap\nWebSocket push\nMiddle\n- [x] Shortcuts\n";
  return {
    original,
    copy,
    merged: null,
    originalFile: { path: conflict.originalPath, bytes: new TextEncoder().encode(original) },
    copyFile: { path: conflict.copyPath, bytes: new TextEncoder().encode(copy) },
  };
}

function openDomModal(displayed: ConflictPreview) {
  const onChoose = vi.fn<(action: ConflictAction) => void>();
  const modal = new ConflictPreviewModal({} as unknown as App, {
    conflict,
    preview: displayed,
    onChoose,
  });
  const root = createEl("div");
  const modalEl = createEl("div");
  Object.assign(modal, { contentEl: root, modalEl });
  modal.onOpen();
  return { modal, root, onChoose };
}

describe("ConflictPreviewModal interactive hunk merge", () => {
  beforeEach(() => { resetObsidianMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("renders numbered hunks, tracks chosen count, previews merged text, and applies in one click", async () => {
    const { modal, root, onChoose } = openDomModal(createDivergentPreview());

    const hunks = root.querySelectorAll(".synch-conflict-hunk");
    expect(hunks).toHaveLength(2);
    expect(root.querySelector(".synch-conflict-hunk-progress")?.textContent).toBe("0 of 2 hunks chosen");

    expect(buttonTexts()).toEqual(["Keep original", "Keep copy", "Apply merged result"]);
    const applyBtn = findButton("Apply merged result");
    expect(applyBtn).toBeDefined();
    expect(applyBtn?.disabled).toBe(true);

    // Choose "Keep copy" for Hunk 1 and "Keep both" for Hunk 2
    const hunk1Copy = hunks[0]!.querySelector('[data-choice="copy"]') as HTMLButtonElement;
    hunk1Copy.click();
    expect(hunk1Copy.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector(".synch-conflict-hunk-progress")?.textContent).toBe("1 of 2 hunks chosen");
    expect(applyBtn?.disabled).toBe(true);

    const hunk2Both = hunks[1]!.querySelector('[data-choice="both"]') as HTMLButtonElement;
    hunk2Both.click();
    expect(hunk2Both.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector(".synch-conflict-hunk-progress")?.textContent).toBe("2 of 2 hunks chosen");
    expect(applyBtn?.disabled).toBe(false);

    // Toggle "Preview merged" on and verify assembled text
    const previewToggle = root.querySelector(".synch-conflict-preview-toggle") as HTMLButtonElement;
    previewToggle.click();
    expect(previewToggle.getAttribute("aria-pressed")).toBe("true");
    const mergedPre = root.querySelector(".synch-conflict-merged-preview");
    expect(mergedPre?.textContent).toBe("# Roadmap\nWebSocket push\nMiddle\n- [ ] Shortcuts\n- [x] Shortcuts\n");

    // Toggle back to hunks and confirm choices persisted
    previewToggle.click();
    expect(previewToggle.getAttribute("aria-pressed")).toBe("false");
    expect(root.querySelectorAll(".synch-conflict-hunk")).toHaveLength(2);
    expect(
      root.querySelectorAll(".synch-conflict-hunk")[0]!.querySelector('[data-choice="copy"]')?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Apply merged result in one click
    await applyBtn?.click();
    expect(onChoose).toHaveBeenCalledOnce();
    expect(onChoose).toHaveBeenCalledWith({
      type: "merge-custom",
      mergedText: "# Roadmap\nWebSocket push\nMiddle\n- [ ] Shortcuts\n- [x] Shortcuts\n",
    });

    modal.onClose();
  });
});
