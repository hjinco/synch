import { Notice, setIcon, setTooltip, type TooltipOptions } from "obsidian";

export const BLOCKED_FILE_WARNING_GLYPH_CLASS = "synch-blocked-file-icon-glyph";

export interface BlockedFileWarningButtonOptions {
  cls: string;
  message: string;
  stopPropagation?: boolean;
  tooltipOptions?: TooltipOptions;
}

export function createBlockedFileWarningButton(
  container: HTMLElement,
  options: BlockedFileWarningButtonOptions,
): HTMLButtonElement {
  const { cls, message, stopPropagation = false, tooltipOptions } = options;
  const button = container.createEl("button", { cls });
  button.setAttribute("type", "button");
  button.setAttribute("aria-label", message);

  const icon = button.createSpan({
    cls: BLOCKED_FILE_WARNING_GLYPH_CLASS,
  });
  icon.setAttribute("aria-hidden", "true");
  setIcon(icon, "triangle-alert");
  setTooltip(button, message, tooltipOptions);

  const showNotice = (): void => {
    new Notice(message);
  };

  button.addEventListener("click", (event) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
    showNotice();
  });

  button.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      if (stopPropagation) {
        event.stopPropagation();
      }
      if (!event.repeat) {
        showNotice();
      }
      return;
    }

    if (event.key === "Escape") {
      if (stopPropagation) {
        event.stopPropagation();
      }
      dismissTooltip(button);
    }
  });

  return button;
}

function dismissTooltip(button: HTMLButtonElement): void {
  if (typeof button.dispatchEvent !== "function" || typeof Event !== "function") {
    return;
  }
  button.dispatchEvent(new Event("mouseleave", { bubbles: false }));
  button.dispatchEvent(new Event("mouseout", { bubbles: true }));
}
