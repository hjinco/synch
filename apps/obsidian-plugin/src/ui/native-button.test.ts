/** @jest-environment jsdom */
import { describe, expect, it, vi } from "bun:test";

import { createNativeButton, createNativeIconButton } from "./native-button";

describe("native button builders", () => {
  it("creates a semantic button with type, aria-label, text, tooltip, and click handler", () => {
    const container = createEl("div");
    const onClick = vi.fn();

    const button = createNativeButton(container, {
      ariaLabel: "Open note.md",
      text: "note.md",
      cls: "example-btn",
      tooltip: "Original: note.md",
      onClick,
    });

    expect(button).toBeInstanceOf(HTMLButtonElement);
    expect(button.type).toBe("button");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Open note.md");
    expect(button.getAttribute("data-tooltip")).toBe("Original: note.md");
    expect(button.textContent).toBe("note.md");
    expect(button.classList.contains("example-btn")).toBe(true);
    expect(button.disabled).toBe(false);

    button.click();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("renders an aria-hidden icon span when icon is provided", () => {
    const container = createEl("div");

    const { button, iconEl } = createNativeIconButton(container, {
      ariaLabel: "Refresh",
      cls: "clickable-icon",
      icon: "refresh-cw",
      iconCls: "custom-icon",
    });

    expect(button).toBeInstanceOf(HTMLButtonElement);
    expect(button.type).toBe("button");
    expect(iconEl.tagName).toBe("SPAN");
    expect(iconEl.getAttribute("aria-hidden")).toBe("true");
    expect(iconEl.getAttribute("data-icon")).toBe("refresh-cw");
    expect(iconEl.classList.contains("custom-icon")).toBe(true);
    expect(button.contains(iconEl)).toBe(true);
  });

  it("sets native disabled state and blocks click activation while disabled", () => {
    const container = createEl("div");
    const onClick = vi.fn();

    const button = createNativeButton(container, {
      ariaLabel: "Refresh",
      disabled: true,
      onClick,
    });

    expect(button.disabled).toBe(true);
    expect(button.hasAttribute("disabled")).toBe(true);

    button.click();
    expect(onClick).not.toHaveBeenCalled();
  });
});
