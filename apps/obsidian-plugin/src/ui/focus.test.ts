/** @jest-environment jsdom */
import { afterEach, describe, expect, it } from "bun:test";

import {
  FOCUS_KEY_ATTR,
  focusScreenEntry,
  isFocusInside,
  withPreservedFocus,
} from "./focus";

afterEach(() => {
  document.body.replaceChildren();
});

describe("withPreservedFocus", () => {
  it("restores focus to the matching data-synch-focus-key including special characters", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const specialKey = `folder:toggle:Work "Q4" [Drafts]\\Sub`;

    const render = (): void => {
      container.replaceChildren();
      for (const key of ["folder:toggle:Alpha", specialKey, "folder:done"]) {
        const btn = document.createElement("button");
        btn.setAttribute(FOCUS_KEY_ATTR, key);
        btn.textContent = key;
        container.append(btn);
      }
    };

    render();
    const initial = container.querySelectorAll("button")[1]!;
    initial.focus();
    expect(document.activeElement).toBe(initial);

    withPreservedFocus(container, render);

    const restored = container.querySelectorAll("button")[1]!;
    expect(restored).not.toBe(initial);
    expect(document.activeElement).toBe(restored);
  });

  it("captures and restores focus on nested inputs inside keyed toggle wrappers", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const render = (checked: boolean): void => {
      container.replaceChildren();
      const wrapper = document.createElement("div");
      wrapper.className = "checkbox-container";
      wrapper.setAttribute(FOCUS_KEY_ATTR, "folder:toggle:Notes");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      wrapper.append(input);
      container.append(wrapper);
    };

    render(false);
    const initialInput = container.querySelector("input")!;
    initialInput.focus();
    expect(document.activeElement).toBe(initialInput);

    withPreservedFocus(container, () => render(true));

    const nextInput = container.querySelector("input")!;
    expect(nextInput).not.toBe(initialInput);
    expect(nextInput.checked).toBe(true);
    expect(document.activeElement).toBe(nextInput);
  });

  it("moves focus to the next sibling row, previous row, or fallback when items are removed", () => {
    const container = document.createElement("div");
    document.body.append(container);
    let items = ["a", "b", "c"];

    const render = (): void => {
      container.replaceChildren();
      const refresh = document.createElement("button");
      refresh.setAttribute(FOCUS_KEY_ATTR, "list:refresh");
      refresh.textContent = "Refresh";
      container.append(refresh);

      for (const id of items) {
        const row = document.createElement("div");
        row.className = "item-row";
        const open = document.createElement("button");
        open.setAttribute(FOCUS_KEY_ATTR, `item:open:${id}`);
        open.textContent = id;
        const dismiss = document.createElement("button");
        dismiss.setAttribute(FOCUS_KEY_ATTR, `item:dismiss:${id}`);
        dismiss.textContent = "Dismiss";
        row.append(open, dismiss);
        container.append(row);
      }
    };

    const options = {
      rowSelector: ".item-row",
      fallbackSelector: `[${FOCUS_KEY_ATTR}="list:refresh"]`,
    };

    // Remove first row -> focus shifts to next row ("b").
    render();
    container.querySelector<HTMLButtonElement>(`[${FOCUS_KEY_ATTR}="item:dismiss:a"]`)!.focus();
    items = ["b", "c"];
    withPreservedFocus(container, render, options);
    expect(document.activeElement?.getAttribute(FOCUS_KEY_ATTR)).toBe("item:open:b");

    // Remove last row ("c") -> focus shifts to remaining previous row ("b").
    container.querySelector<HTMLButtonElement>(`[${FOCUS_KEY_ATTR}="item:dismiss:c"]`)!.focus();
    items = ["b"];
    withPreservedFocus(container, render, options);
    expect(document.activeElement?.getAttribute(FOCUS_KEY_ATTR)).toBe("item:open:b");

    // Remove final row ("b") -> focus shifts to fallback refresh control.
    container.querySelector<HTMLButtonElement>(`[${FOCUS_KEY_ATTR}="item:dismiss:b"]`)!.focus();
    items = [];
    withPreservedFocus(container, render, options);
    expect(document.activeElement?.getAttribute(FOCUS_KEY_ATTR)).toBe("list:refresh");
  });

  it("preserves scroll position on both the container and an optional scrollSelector child", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const render = (): void => {
      container.replaceChildren();
      const list = document.createElement("div");
      list.className = "scroll-list";
      const btn = document.createElement("button");
      btn.setAttribute(FOCUS_KEY_ATTR, "item:1");
      list.append(btn);
      container.append(list);
    };

    render();
    container.scrollTop = 45;
    container.scrollLeft = 10;
    const listBefore = container.querySelector<HTMLElement>(".scroll-list")!;
    listBefore.scrollTop = 180;
    container.querySelector("button")!.focus();

    withPreservedFocus(container, render, { scrollSelector: ".scroll-list" });

    expect(container.scrollTop).toBe(45);
    expect(container.scrollLeft).toBe(10);
    expect(container.querySelector<HTMLElement>(".scroll-list")!.scrollTop).toBe(180);
    expect(document.activeElement?.getAttribute(FOCUS_KEY_ATTR)).toBe("item:1");
  });

  it("does not steal focus when activeElement is outside the container", () => {
    const outsideInput = document.createElement("input");
    const container = document.createElement("div");
    document.body.append(outsideInput, container);

    const render = (): void => {
      container.replaceChildren();
      const btn = document.createElement("button");
      btn.setAttribute(FOCUS_KEY_ATTR, "refresh");
      container.append(btn);
    };

    render();
    outsideInput.focus();
    expect(document.activeElement).toBe(outsideInput);

    withPreservedFocus(container, render, {
      targetKey: "refresh",
      fallbackSelector: `[${FOCUS_KEY_ATTR}="refresh"]`,
    });

    expect(document.activeElement).toBe(outsideInput);
  });

  it("uses container.ownerDocument.activeElement rather than global document.activeElement", () => {
    const mainInput = document.createElement("input");
    document.body.append(mainInput);
    mainInput.focus();

    const popoutDoc = document.implementation.createHTMLDocument("popout");
    const container = popoutDoc.createElement("div");
    popoutDoc.body.append(container);

    let popoutActive: Element | null = null;
    Object.defineProperty(popoutDoc, "activeElement", {
      configurable: true,
      get: () => popoutActive ?? popoutDoc.body,
    });

    const render = (): void => {
      container.replaceChildren();
      const btn = popoutDoc.createElement("button");
      btn.setAttribute(FOCUS_KEY_ATTR, "popout:btn");
      btn.focus = () => {
        popoutActive = btn;
      };
      container.append(btn);
    };

    render();
    const initial = container.querySelector("button")!;
    initial.focus();
    expect(isFocusInside(container)).toBe(true);
    expect(document.activeElement).toBe(mainInput);

    withPreservedFocus(container, render);

    const restored = container.querySelector("button")!;
    expect(restored).not.toBe(initial);
    expect(popoutDoc.activeElement).toBe(restored);
    expect(document.activeElement).toBe(mainInput);
  });
});

describe("focusScreenEntry", () => {
  it("focuses a programmatically focusable h2 heading when present", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const back = document.createElement("button");
    back.textContent = "Back";
    const heading = document.createElement("h2");
    heading.textContent = "Vault name";
    heading.setAttribute("tabindex", "-1");
    const input = document.createElement("input");
    container.append(back, heading, input);

    const focused = focusScreenEntry(container);
    expect(focused).toBe(heading);
    expect(document.activeElement).toBe(heading);
  });

  it("falls back to the first enabled interactive control when no heading is present", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const disabledButton = document.createElement("button");
    disabledButton.disabled = true;
    const input = document.createElement("input");
    container.append(disabledButton, input);

    const focused = focusScreenEntry(container);
    expect(focused).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});
