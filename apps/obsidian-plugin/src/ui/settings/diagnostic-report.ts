import { Notice, Setting } from "obsidian";
import { labelSettingControl } from "../accessible-form";

export function addReportArea(
  container: HTMLElement,
  text: string,
  label: string,
  rows = 20,
): HTMLTextAreaElement {
  const setting = new Setting(container);
  setting.settingEl.addClass("synch-diagnostics-log-setting");
  let area!: HTMLTextAreaElement;
  setting.addTextArea(component => {
    component.setValue(text);
    area = component.inputEl;
    area.readOnly = true;
    area.rows = rows;
    area.classList.add("synch-diagnostics-textarea");
    labelSettingControl(setting, area, { label });
  });
  return area;
}

export async function copyReport(
  text: string, area: HTMLTextAreaElement | null, messages: { copied: string; copyFailed: string },
): Promise<void> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      new Notice(messages.copied);
      return;
    }
  } catch {
    // The system clipboard can be unavailable in an embedded webview.
  }
  if (area) {
    area.focus();
    area.select();
  }
  new Notice(messages.copyFailed);
}
