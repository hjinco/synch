/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import type {
  App,
  WorkspaceLeaf,
} from "obsidian";
import type { VaultKeyRequest } from "@synch/sync-client/remote";
import type {
  SynchConflictFile,
  SynchDeletedFile,
  SynchEntryVersion,
} from "./contracts";
import { installObsidianDom } from "../test-support/obsidian-dom";
import { FOCUS_KEY_ATTR } from "./focus";

installObsidianDom();

// Real jsdom-backed Obsidian UI stubs so we can verify actual DOM focus restoration
// across all five views without relying on MockElement.
class DomButtonComponent {
  buttonEl: HTMLButtonElement;
  private clickHandler: (() => void | Promise<void>) | null = null;

  constructor(container: HTMLElement) {
    this.buttonEl = container.ownerDocument.createElement("button");
    this.buttonEl.addEventListener("click", () => {
      void this.clickHandler?.();
    });
    container.append(this.buttonEl);
  }

  setButtonText(text: string): this {
    this.buttonEl.textContent = text;
    return this;
  }

  setSecondary(): this {
    this.buttonEl.classList.add("mod-secondary");
    return this;
  }

  setCta(): this {
    this.buttonEl.classList.add("mod-cta");
    return this;
  }

  setDestructive(): this {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }

  setDisabled(disabled: boolean): this {
    this.buttonEl.disabled = disabled;
    return this;
  }

  onClick(handler: () => void | Promise<void>): this {
    this.clickHandler = handler;
    return this;
  }
}

class DomToggleComponent {
  toggleEl: HTMLDivElement;
  inputEl: HTMLInputElement;
  private changeHandler: ((value: boolean) => void | Promise<void>) | null = null;

  constructor(container: HTMLElement) {
    const doc = container.ownerDocument;
    this.toggleEl = doc.createElement("div");
    this.toggleEl.className = "checkbox-container";
    this.inputEl = doc.createElement("input");
    this.inputEl.type = "checkbox";
    this.inputEl.addEventListener("change", () => {
      void this.changeHandler?.(this.inputEl.checked);
    });
    this.toggleEl.append(this.inputEl);
    container.append(this.toggleEl);
  }

  setValue(value: boolean): this {
    this.inputEl.checked = value;
    return this;
  }

  setDisabled(disabled: boolean): this {
    this.inputEl.disabled = disabled;
    this.toggleEl.classList.toggle("is-disabled", disabled);
    return this;
  }

  onChange(handler: (value: boolean) => void | Promise<void>): this {
    this.changeHandler = handler;
    return this;
  }
}

class DomTextComponent {
  inputEl: HTMLInputElement;
  private changeHandler: ((value: string) => void | Promise<void>) | null = null;

  constructor(container: HTMLElement) {
    this.inputEl = container.ownerDocument.createElement("input");
    this.inputEl.type = "text";
    this.inputEl.addEventListener("input", () => {
      void this.changeHandler?.(this.inputEl.value);
    });
    container.append(this.inputEl);
  }

  setPlaceholder(value: string): this {
    this.inputEl.placeholder = value;
    return this;
  }

  setValue(value: string): this {
    this.inputEl.value = value;
    return this;
  }

  onChange(handler: (value: string) => void | Promise<void>): this {
    this.changeHandler = handler;
    return this;
  }
}

class DomSetting {
  settingEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  descEl: HTMLDivElement;
  controlEl: HTMLDivElement;

  constructor(containerEl: HTMLElement) {
    const doc = containerEl.ownerDocument;
    this.settingEl = doc.createElement("div");
    this.settingEl.className = "setting-item";
    const infoEl = doc.createElement("div");
    infoEl.className = "setting-item-info";
    this.nameEl = doc.createElement("div");
    this.nameEl.className = "setting-item-name";
    this.descEl = doc.createElement("div");
    this.descEl.className = "setting-item-description";
    infoEl.append(this.nameEl, this.descEl);
    this.controlEl = doc.createElement("div");
    this.controlEl.className = "setting-item-control";
    this.settingEl.append(infoEl, this.controlEl);
    containerEl.append(this.settingEl);
  }

  setName(name: string): this {
    this.nameEl.textContent = name;
    return this;
  }

  setDesc(desc: string): this {
    this.descEl.textContent = desc;
    return this;
  }

  setHeading(): this {
    this.settingEl.classList.add("setting-item-heading");
    return this;
  }

  addToggle(cb: (toggle: DomToggleComponent) => void): this {
    cb(new DomToggleComponent(this.controlEl));
    return this;
  }

  addButton(cb: (button: DomButtonComponent) => void): this {
    cb(new DomButtonComponent(this.controlEl));
    return this;
  }

  addExtraButton(cb: (button: DomButtonComponent & { extraSettingsEl: HTMLElement; setIcon(): void; setTooltip(): void }) => void): this {
    const button = new DomButtonComponent(this.controlEl);
    cb(Object.assign(button, { extraSettingsEl: button.buttonEl, setIcon() {}, setTooltip() {} }));
    return this;
  }

  addText(cb: (text: DomTextComponent) => void): this {
    cb(new DomTextComponent(this.controlEl));
    return this;
  }
}

class DomModal {
  titleEl = document.createElement("div");
  modalEl: HTMLDivElement;
  contentEl: HTMLDivElement;

  constructor(public app: unknown) {
    this.modalEl = document.createElement("div");
    this.modalEl.className = "modal";
    this.contentEl = document.createElement("div");
    this.contentEl.className = "modal-content";
    this.titleEl.className = "modal-title";
    this.modalEl.append(this.titleEl, this.contentEl);
  }

  setTitle(title: string): this {
    this.titleEl.textContent = title;
    return this;
  }

  open(): void {
    document.body.append(this.modalEl);
    this.onOpen();
  }

  close(): void {
    this.onClose();
    this.modalEl.remove();
  }

  onOpen(): void {}
  onClose(): void {}
}

class DomItemView {
  containerEl: HTMLDivElement & { isShown(): boolean };
  contentEl: HTMLDivElement;

  constructor(public leaf: WorkspaceLeaf) {
    this.containerEl = Object.assign(document.createElement("div"), {
      isShown: () => true,
    });
    this.contentEl = document.createElement("div");
    this.containerEl.append(this.contentEl);
    document.body.append(this.containerEl);
  }
}

vi.mock("obsidian", () => ({
  App: class {},
  Modal: DomModal,
  ConfirmationModal: class extends DomModal {
    buttonContainerEl = this.modalEl.createDiv();

    addButton(configure: (button: DomButtonComponent) => void): this {
      configure(new DomButtonComponent(this.buttonContainerEl));
      return this;
    }

    addCancelButton(label: string): this {
      return this.addButton((button) => button.setButtonText(label).onClick(() => this.close()));
    }
  },
  ItemView: DomItemView,
  Setting: DomSetting,
  Notice: class {
    constructor(_message: string) {}
  },
  TFile: class {},
  setIcon: (el: HTMLElement, icon: string) => {
    el.setAttribute("data-icon", icon);
  },
  setTooltip: (el: HTMLElement, tooltip: string) => {
    el.setAttribute("data-tooltip", tooltip);
  },
  getLanguage: () => "en",
}));

vi.mock("@synch/sync-runtime/rules", () => ({
  getConflictOriginalPath: () => null,
  isImagePath: () => false,
}));

vi.mock("./conflicts/conflict-preview-modal", () => ({
  ConflictPreviewModal: class {
    open() {}
  },
}));

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const { FolderSelectionModal } = await import("./settings/modals/folder-selection-modal");
const { DeletedFilesModal } = await import("./settings/modals/deleted-files-modal");
const { SynchConflictView } = await import("./conflicts/conflict-view");
const { SynchVersionHistoryView } = await import("./version-history/version-history-view");
const { ConnectVaultModal } = await import("./remote-vault/connect-vault-modal");

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("FolderSelectionModal focus restoration", () => {
  it("keeps focus on the toggled folder control across rerender", () => {
    const modal = new FolderSelectionModal({} as App, {
      labels: {
        header: "Folders",
        selectHint: "Select",
        availableEmpty: "Empty",
        inherited: (parent) => parent,
      },
      availableFolders: ["Alpha", "Alpha/Child", "Beta"],
      initialSelection: [],
      onSubmit: async () => {},
    });
    modal.open();

    const alphaInput = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="folder:toggle:Alpha"] input`,
    )!;
    alphaInput.focus();
    expect(document.activeElement).toBe(alphaInput);

    alphaInput.checked = true;
    alphaInput.dispatchEvent(new Event("change"));

    const nextAlphaInput = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="folder:toggle:Alpha"] input`,
    )!;
    expect(nextAlphaInput).toBe(alphaInput);
    expect(nextAlphaInput.checked).toBe(true);
    expect(document.activeElement).toBe(nextAlphaInput);
  });
});

describe("DeletedFilesModal focus restoration", () => {
  function makeDeletedFile(id: string): SynchDeletedFile {
    return {
      entryId: id,
      path: `${id}.md`,
      deletedAt: 1_700_000_000_000,
      revision: 1,
    };
  }

  it("keeps focus on Select all and per-item toggles and preserves list scroll position", async () => {
    const page1 = [makeDeletedFile("e1"), makeDeletedFile("e2")];
    const page2 = [makeDeletedFile("e3")];
    let pageCalls = 0;

    const modal = new DeletedFilesModal({} as App, {
      listDeletedFiles: async (before) => {
        pageCalls++;
        if (before === null) {
          return {
            files: page1,
            hasMore: true,
            nextBefore: { deletedAt: 1, entryId: "e2" },
          };
        }
        return { files: page2, hasMore: false, nextBefore: null };
      },
      previewDeletedFile: async () => ({
        status: "unavailable",
        path: "e1.md",
        reason: null,
        capturedAt: 0,
        message: "unused",
      }),
      restoreDeletedFiles: async () => ({ restored: 0, failures: [] }),
      purgeDeletedFiles: async () => ({ purged: 0, failures: [] }),
    });

    modal.open();
    await tick();
    expect(pageCalls).toBe(1);

    // Toggle per-item checkbox and check scrollTop + focus restoration.
    const listBefore = modal.contentEl.querySelector<HTMLElement>(".synch-deleted-files-list")!;
    listBefore.scrollTop = 140;

    const itemToggle = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="deleted:toggle:e2"] input`,
    )!;
    itemToggle.focus();
    itemToggle.checked = true;
    itemToggle.dispatchEvent(new Event("change"));

    const nextItemToggle = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="deleted:toggle:e2"] input`,
    )!;
    expect(document.activeElement).toBe(nextItemToggle);
    expect(
      modal.contentEl.querySelector<HTMLElement>(".synch-deleted-files-list")!.scrollTop,
    ).toBe(140);

    // Toggle Select all.
    const selectAll = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="deleted:select-all"] input`,
    )!;
    selectAll.focus();
    selectAll.checked = true;
    selectAll.dispatchEvent(new Event("change"));

    const nextSelectAll = modal.contentEl.querySelector<HTMLInputElement>(
      `[${FOCUS_KEY_ATTR}="deleted:select-all"] input`,
    )!;
    expect(document.activeElement).toBe(nextSelectAll);

    // Activate Load more -> moves focus to the first newly appended entry.
    const loadMore = modal.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="deleted:load-more"]`,
    )!;
    loadMore.focus();
    loadMore.click();
    await tick();

    const firstNewPreview = modal.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="deleted:preview:e3"]`,
    )!;
    expect(document.activeElement).toBe(firstNewPreview);
  });
});

describe("SynchConflictView focus restoration", () => {
  function makeConflict(name: string): SynchConflictFile {
    return {
      originalPath: `${name}.md`,
      copyPath: `${name}.sync-conflict-20260424-001419.md`,
      originalExists: true,
      originalSize: 10,
      copySize: 20,
      modifiedAt: 1_700_000_000_000,
    };
  }

  it("moves focus to the next conflict row on dismiss, then to refresh when empty, without stealing external focus", async () => {
    let remaining = [makeConflict("first"), makeConflict("second")];
    const view = new SynchConflictView({} as WorkspaceLeaf, {
      listConflicts: async () => [...remaining],
      previewConflict: async () => {
        throw new Error("unused");
      },
      resolveConflict: async () => {},
      hideConflict: (copyPath) => {
        remaining = remaining.filter((item) => item.copyPath !== copyPath);
      },
    });

    await view.onOpen();

    // Dismiss first conflict -> focus moves to second conflict row.
    const firstDismiss = view.contentEl.querySelector<HTMLElement>(
      `[${FOCUS_KEY_ATTR}="conflict:dismiss:first.sync-conflict-20260424-001419.md"]`,
    )!;
    firstDismiss.focus();
    firstDismiss.click();
    await tick();

    const secondSelect = view.contentEl.querySelector<HTMLElement>(
      `[${FOCUS_KEY_ATTR}="conflict:select:second.sync-conflict-20260424-001419.md"]`,
    )!;
    expect(document.activeElement).toBe(secondSelect);

    // Dismiss final conflict -> focus moves to refresh control.
    const secondDismiss = view.contentEl.querySelector<HTMLElement>(
      `[${FOCUS_KEY_ATTR}="conflict:dismiss:second.sync-conflict-20260424-001419.md"]`,
    )!;
    secondDismiss.focus();
    secondDismiss.click();
    await tick();

    const refresh = view.contentEl.querySelector<HTMLElement>(
      `[${FOCUS_KEY_ATTR}="conflict:refresh"]`,
    )!;
    expect(document.activeElement).toBe(refresh);

    // Background refresh while focus is outside must not steal focus.
    const outsideInput = document.createElement("input");
    document.body.append(outsideInput);
    outsideInput.focus();
    await view.refresh();
    expect(document.activeElement).toBe(outsideInput);
  });
});

describe("SynchVersionHistoryView focus restoration", () => {
  function makeVersion(id: string): SynchEntryVersion {
    return {
      versionId: id,
      capturedAt: 1_700_000_000_000,
      op: "upsert",
      reason: "manual",
    };
  }

  it("restores focus on Load more and manual Refresh, and never steals focus on automatic refresh", async () => {
    const view = new SynchVersionHistoryView({} as WorkspaceLeaf, {
      listActiveFileVersions: async (before) => {
        if (before === null) {
          return {
            status: "ready",
            path: "notes/hello.md",
            dirty: false,
            versions: [makeVersion("v1")],
            hasMore: true,
            nextBefore: { capturedAt: 1, versionId: "v1" },
          };
        }
        return {
          status: "ready",
          path: "notes/hello.md",
          dirty: false,
          versions: [makeVersion("v2")],
          hasMore: false,
          nextBefore: null,
        };
      },
      previewActiveFileVersion: async () => {
        throw new Error("unused");
      },
      restoreActiveFileVersion: async () => {},
    });

    await view.onOpen();

    // Activate Load more -> focus moves to first newly appended version row.
    const loadMore = view.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="history:load-more"]`,
    )!;
    loadMore.focus();
    loadMore.click();
    await tick();

    const v2Preview = view.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="history:preview:v2"]`,
    )!;
    expect(document.activeElement).toBe(v2Preview);

    // Activate Refresh -> focus stays on Refresh.
    const refresh = view.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="history:refresh"]`,
    )!;
    refresh.focus();
    refresh.click();
    await tick();

    const nextRefresh = view.contentEl.querySelector<HTMLButtonElement>(
      `[${FOCUS_KEY_ATTR}="history:refresh"]`,
    )!;
    expect(document.activeElement).toBe(nextRefresh);

    // Automatic refresh while focus is outside must not steal focus.
    const outsideInput = document.createElement("input");
    document.body.append(outsideInput);
    outsideInput.focus();
    await view.refresh("automatic");
    expect(document.activeElement).toBe(outsideInput);
  });
});

describe("ConnectVaultModal screen transition focus", () => {
  it("updates and focuses the native modal title when switching vault screens", async () => {
    const vaultItem = {
      vault: {
        id: "vault-1",
        name: "Team notes",
        personal: false,
        canManage: false,
        status: "active" as const,
        shared: true,
        members: [],
      },
      organizationName: "Team",
      sharingEnabled: true,
    };

    const flow = {
      assertCurrentAccount: vi.fn(),
      list: vi.fn(async () => [vaultItem]),
      blockingReason: vi.fn(async (): Promise<string | null> => null),
      needsMergeWarning: vi.fn(async () => false),
      localRequest: vi.fn(async (): Promise<VaultKeyRequest | null> => null),
      verificationCode: vi.fn(async () => "code"),
      request: vi.fn(async () => {}),
      connect: vi.fn(async () => {}),
    };

    const modal = new ConnectVaultModal({} as App, flow as never, null);
    modal.open();
    await tick();

    const listTitle = modal.titleEl.textContent;
    expect(listTitle).toBeTruthy();
    // Focus the vault choice button and activate it to enter the access screen.
    const choiceButton = modal.contentEl.querySelector<HTMLButtonElement>(
      ".synch-connect-choice button",
    )!;
    choiceButton.focus();
    choiceButton.click();
    await tick();

    expect(modal.contentEl.querySelector("h2")).toBeNull();
    expect(modal.contentEl.querySelector('input[type="password"]')).not.toBeNull();
    expect(modal.buttonContainerEl.hidden).toBe(false);
    expect(modal.buttonContainerEl.querySelectorAll("button")).toHaveLength(2);
    const accessHeading = modal.titleEl;
    expect(accessHeading.textContent).toBe("Team notes");
    expect(accessHeading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(accessHeading);

    // Activate Back button to return to the vault list screen.
    const backButton = modal.buttonContainerEl.querySelector<HTMLButtonElement>(
      "button.mod-secondary",
    )!;
    backButton.focus();
    backButton.click();
    await tick();

    expect(modal.buttonContainerEl.hidden).toBe(true);
    expect(modal.buttonContainerEl.querySelector("button")).toBeNull();
    const listHeading = modal.titleEl;
    expect(listHeading.textContent).toBe(listTitle);
    expect(listHeading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(listHeading);
  });
});
