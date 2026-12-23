/** @jest-environment jsdom */
import { expect, it } from "bun:test";

it("creates native HTML elements and installs helpers on existing jsdom nodes", () => {
  const root = document.body.createEl("div");
  try {
    root.createSpan("label");
    const button = createEl(
      "button",
      {
        parent: root,
        prepend: true,
        cls: ["action", "primary"],
        attr: { "aria-pressed": false },
      },
      (el) => el.createSpan({ text: "Sync" }),
    );

    expect(button).toBeInstanceOf(HTMLButtonElement);
    expect(root.firstElementChild).toBe(button);
    expect(button.className).toBe("action primary");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.textContent).toBe("Sync");
    expect(root.lastElementChild?.className).toBe("label");
    root.empty();
    expect(root.childNodes).toHaveLength(0);
  } finally {
    root.remove();
  }
});
