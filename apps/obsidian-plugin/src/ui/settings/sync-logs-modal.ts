import { App, Modal, Notice, Setting } from "obsidian";

import { t } from "../../i18n";
import { LiveRegionAnnouncer } from "../live-region";
import { addReportArea, copyReport } from "./diagnostic-report";
import type { SynchSyncLogs } from "../contracts";

export class SyncLogsModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private refreshTimer?: number;
  private textArea: HTMLTextAreaElement | null = null;
  private announcer: LiveRegionAnnouncer | null = null;

  constructor(
    app: App,
    private readonly options: {
      getSyncLogs: () => SynchSyncLogs;
      clearSyncLogs: () => void | Promise<void>;
      subscribeSyncLogs: (listener: () => void) => () => void;
    },
  ) {
    super(app);
  }

  onOpen(): void {
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    this.render();
    this.unsubscribe = this.options.subscribeSyncLogs(() => {
      this.refreshTimer ??= window.setTimeout(() => {
        this.refreshTimer = undefined;
        this.refresh();
      }, 50);
    });
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.textArea = null;
    this.announcer?.destroy();
    this.announcer = null;
    this.contentEl.empty();
  }

  private render(snapshot = this.options.getSyncLogs()): void {
    const { contentEl } = this;
    contentEl.empty();
    this.textArea = null;
    new Setting(contentEl).setName(t("diagnostics.title")).setHeading();

    let textArea: HTMLTextAreaElement | null = null;
    if (snapshot.count === 0) {
      contentEl.createEl("p", {
        cls: "synch-diagnostics-empty",
        text: t("diagnostics.empty"),
      });
      this.announcer?.polite(t("diagnostics.empty"));
    } else {
      textArea = addReportArea(contentEl, snapshot.text, t("diagnostics.title"));
      this.textArea = textArea;
    }

    const actions = new Setting(contentEl);
    actions.settingEl.addClass("synch-diagnostics-actions");
    if (textArea) {
      const currentTextArea = textArea;
      actions.addButton((button) =>
        button.setButtonText(t("diagnostics.clear")).onClick(async () => {
          try {
            await this.options.clearSyncLogs();
            new Notice(t("diagnostics.cleared"));
            this.announcer?.polite(t("diagnostics.cleared"), { repeat: true });
          } catch {
            new Notice(t("diagnostics.clearFailed"));
            this.announcer?.assertive(t("diagnostics.clearFailed"), { repeat: true });
          }
        }),
      );
      actions.addButton((button) =>
        button
          .setButtonText(t("diagnostics.copy"))
          .setCta()
          .onClick(async () => {
            const copied = await copyReport(
              this.options.getSyncLogs().text,
              currentTextArea,
              { copied: t("diagnostics.copied"), copyFailed: t("diagnostics.copyFailed") },
            );
            if (copied) {
              this.announcer?.polite(t("diagnostics.copied"), { repeat: true });
            } else {
              this.announcer?.assertive(t("diagnostics.copyFailed"), { repeat: true });
            }
          }),
      );
    }
    actions.addButton((button) =>
      button.setButtonText(t("close")).onClick(() => {
        this.close();
      }),
    );
  }

  private refresh(): void {
    const snapshot = this.options.getSyncLogs();
    if (snapshot.count > 0 && this.textArea) {
      this.textArea.value = snapshot.text;
      return;
    }
    this.render(snapshot);
  }
}
