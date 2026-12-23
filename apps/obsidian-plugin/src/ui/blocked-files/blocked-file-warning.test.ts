/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { getNotices, resetObsidianMocks } from "../../test-stubs/obsidian";
import {
  BLOCKED_FILE_WARNING_GLYPH_CLASS,
  createBlockedFileWarningButton,
} from "./blocked-file-warning";

describe("createBlockedFileWarningButton", () => {
  beforeEach(resetObsidianMocks);

  it("renders a native button with aria-label and a decorative aria-hidden icon span", () => {
    const container = createEl("div");
    const message = "File path is incompatible.";

    const button = createBlockedFileWarningButton(container, {
      cls: "synch-blocked-file-icon",
      message,
      tooltipOptions: { delay: 1, placement: "right" },
    });

    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.classList.contains("synch-blocked-file-icon")).toBe(true);
    expect(button.getAttribute("aria-label")).toBe(message);
    expect(button.getAttribute("aria-hidden")).toBeNull();
    expect(button.getAttribute("data-tooltip")).toBe(message);
    expect(button.getAttribute("data-tooltip-delay")).toBe("1");
    expect(button.getAttribute("data-tooltip-placement")).toBe("right");

    const glyph = button.firstElementChild;
    expect(glyph?.tagName).toBe("SPAN");
    expect(glyph?.classList.contains(BLOCKED_FILE_WARNING_GLYPH_CLASS)).toBe(true);
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    expect(glyph?.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows a notice on click, Enter, and Space without propagating when stopPropagation is enabled", () => {
    const container = createEl("div");
    const parentClick = vi.fn();
    const parentKeydown = vi.fn();
    container.addEventListener("click", parentClick);
    container.addEventListener("keydown", parentKeydown);
    const message = "Blocked file warning";

    const button = createBlockedFileWarningButton(container, {
      cls: "synch-blocked-file-icon",
      message,
      stopPropagation: true,
    });

    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(getNotices()).toEqual([{ message, timeout: undefined }]);
    expect(parentClick).not.toHaveBeenCalled();

    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(getNotices()).toHaveLength(2);
    expect(parentKeydown).not.toHaveBeenCalled();

    const spaceEvent = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    button.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(getNotices()).toHaveLength(3);
    expect(parentKeydown).not.toHaveBeenCalled();
  });

  it("dismisses any visible tooltip on Escape without showing a notice", () => {
    const container = createEl("div");
    const button = createBlockedFileWarningButton(container, {
      cls: "synch-blocked-file-icon",
      message: "Blocked file warning",
      stopPropagation: true,
    });
    const onMouseLeave = vi.fn();
    const onMouseOut = vi.fn();
    button.addEventListener("mouseleave", onMouseLeave);
    button.addEventListener("mouseout", onMouseOut);

    button.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    expect(onMouseLeave).toHaveBeenCalledTimes(1);
    expect(onMouseOut).toHaveBeenCalledTimes(1);
    expect(getNotices()).toEqual([]);
  });
});
