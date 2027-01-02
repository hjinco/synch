import { Notice } from "obsidian";

// Use the public DocumentFragment API, including on Obsidian 1.13.
export function showActionNotice(message: string, action: string, onClick: () => void): void {
  const fragment = createFragment(content => {
    const container = content.createDiv({ cls: "synch-action-notice" });
    container.createDiv({ text: message });
    const button = container.createEl("button", { cls: "mod-cta", text: action, attr: { type: "button" } });
    button.addEventListener("click", () => {
      notice.hide();
      onClick();
    });
  });
  const notice = new Notice(fragment, 10_000);
  notice.messageEl.addClass("synch-notice-message");
}
