import { App, Modal, Setting } from "obsidian";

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

class ConfirmModal extends Modal {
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
    this.contentEl.empty();
    if (this.title) {
      this.setTitle(this.title);
    }
    this.contentEl.createEl("p", { text: this.message });
    new Setting(this.contentEl)
      .addButton((button) =>
        button.setButtonText(t("cancel")).onClick(() => {
          this.close();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText(this.confirmText)
          .setDestructive()
          .setCta()
          .onClick(() => {
            this.confirmed = true;
            this.close();
          }),
      );
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.confirmed);
    this.resolver = null;
  }
}
