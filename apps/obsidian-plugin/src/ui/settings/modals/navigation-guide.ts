import { Modal, Setting } from "obsidian";
import { t } from "../../../i18n";
import { copyToClipboard } from "../../clipboard";

export class NavigationGuide extends Modal {
  onOpen(): void {
    this.setTitle(t("navigation.title"));
    const command = t("status.show");
    const steps = this.contentEl.createEl("ol", { cls: "synch-navigation-steps" });
    steps.createEl("li", { text: t("navigation.path") });
    steps.createEl("li", { text: t("navigation.search") });
    steps.createEl("li", { text: t("navigation.select", { command }) });

    new Setting(this.contentEl)
      .setName(command)
      .addButton(button => button
        .setButtonText(t("navigation.copy"))
        .setCta()
        .onClick(async () => {
          await copyToClipboard(command, {
            copied: t("navigation.copied"),
            copyFailed: t("navigation.copyFailed"),
          });
        }));
    this.contentEl.createEl("p", { text: t("navigation.availability"), cls: "setting-item-description" });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
