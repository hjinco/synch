import { App, ConfirmationModal } from "obsidian";

import { t } from "../../i18n";

export async function openConfirmModal(
  app: App,
  message: string,
  confirmText: string,
  title?: string,
): Promise<boolean> {
  return await new ConfirmModal(app, message, confirmText, title).openAndWait();
}

export async function confirmDisconnectVault(app: App): Promise<boolean> {
  return await openConfirmModal(
    app,
    t("vault.disconnectConfirm"),
    t("vault.disconnect"),
    t("vault.disconnectConfirmTitle"),
  );
}

export async function confirmSignOut(app: App): Promise<boolean> {
  return await openConfirmModal(
    app,
    t("auth.signOutConfirm"),
    t("auth.signOut"),
    t("auth.signOutConfirmTitle"),
  );
}

class ConfirmModal extends ConfirmationModal {
  private confirmed = false;
  private resolver: ((confirmed: boolean) => void) | null = null;

  constructor(
    app: App,
    private readonly message: string,
    private readonly confirmText: string,
    private readonly title?: string,
  ) {
    super(app);
  }

  openAndWait(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  onOpen(): void {
    if (this.title) {
      this.setTitle(this.title);
    }
    this.contentEl.createEl("p", { text: this.message });
    this.addCancelButton(t("cancel"));
    this.addButton((button) => {
      button.setButtonText(this.confirmText).setDestructive().setCta().onClick(() => {
        this.confirmed = true;
      });
    });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.confirmed);
    this.resolver = null;
  }
}
