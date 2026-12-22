import { setIcon, setTooltip } from "obsidian";

export interface NativeButtonOptions {
  ariaLabel: string;
  cls?: string | string[];
  text?: string;
  icon?: string;
  iconCls?: string | string[];
  disabled?: boolean;
  tooltip?: string;
  onClick?: (event: MouseEvent) => void;
}

export interface NativeIconButtonResult {
  button: HTMLButtonElement;
  iconEl: HTMLSpanElement;
}

function createButtonIcon(
  button: HTMLButtonElement,
  iconCls?: string | string[],
  icon?: string,
): HTMLSpanElement {
  const iconEl = button.createSpan({
    cls: iconCls ?? "synch-native-button-icon",
  });
  iconEl.setAttribute("aria-hidden", "true");
  if (icon) {
    setIcon(iconEl, icon);
  }
  return iconEl;
}

function buildNativeButton(
  container: HTMLElement,
  options: NativeButtonOptions,
): { button: HTMLButtonElement; iconEl: HTMLSpanElement | null } {
  const button = container.createEl("button", {
    cls: options.cls,
    text: options.text,
    type: "button",
    attr: {
      "aria-label": options.ariaLabel,
    },
  });
  // Ensure type and aria-label are present even under minimal DOM stubs.
  button.setAttribute("type", "button");
  button.setAttribute("aria-label", options.ariaLabel);
  button.disabled = Boolean(options.disabled);

  const iconEl = options.icon
    ? createButtonIcon(button, options.iconCls, options.icon)
    : null;

  if (options.tooltip) {
    setTooltip(button, options.tooltip);
  }

  if (options.onClick) {
    const onClick = options.onClick;
    button.addEventListener("click", (event) => {
      if (button.disabled) {
        return;
      }
      onClick(event);
    });
  }

  return { button, iconEl };
}

export function createNativeButton(
  container: HTMLElement,
  options: NativeButtonOptions,
): HTMLButtonElement {
  return buildNativeButton(container, options).button;
}

export function createNativeIconButton(
  container: HTMLElement,
  options: NativeButtonOptions,
): NativeIconButtonResult {
  const { button, iconEl } = buildNativeButton(container, options);
  return {
    button,
    iconEl: iconEl ?? createButtonIcon(button, options.iconCls, options.icon),
  };
}
