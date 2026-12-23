import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollArea } from "./scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select";
import { AccountMenu } from "../account-menu";
import { VaultActions } from "../vault-actions";
import { translator } from "../../lib/i18n";
import { session } from "../../pages/flow-fixtures";

function mockTouchPrimary(enabled: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      media,
      matches: enabled && media === "(pointer: coarse)",
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    }),
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    configurable: true,
    value: enabled ? 5 : 0,
  });
}

function ancestorsBetween(descendant: Element, ancestor: Element): Element[] {
  const between: Element[] = [];
  let current = descendant.parentElement;
  while (current && current !== ancestor) {
    between.push(current);
    current = current.parentElement;
  }
  return between;
}

afterEach(() => {
  mockTouchPrimary(false);
});

describe("ScrollArea focusableViewport", () => {
  it("preserves default focusable viewport on desktop", () => {
    mockTouchPrimary(false);
    const { container } = render(
      <ScrollArea>
        <div>Scrollable content</div>
      </ScrollArea>,
    );

    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport?.hasAttribute("tabindex")).toBe(true);
  });

  it("preserves default group role and tabIndex=0 on touch-primary devices", async () => {
    mockTouchPrimary(true);
    const { container } = render(
      <ScrollArea>
        <div>Touch scrollable content</div>
      </ScrollArea>,
    );

    await waitFor(() => {
      const root = container.querySelector('[data-slot="scroll-area"]');
      expect(root?.getAttribute("role")).toBe("group");
      expect(root?.getAttribute("aria-roledescription")).toBe("scroll area");
    });

    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport?.getAttribute("tabindex")).toBe("0");
  });

  it("omits tabindex on desktop when focusableViewport is false and does not re-inject it on scroll", async () => {
    mockTouchPrimary(false);
    const { container } = render(
      <ScrollArea focusableViewport={false}>
        <div>Menu items</div>
      </ScrollArea>,
    );

    const viewport = container.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport?.hasAttribute("tabindex")).toBe(false);

    // Simulate overflowing content and a scroll event to ensure Base UI does not
    // re-inject tabindex="-1" or tabindex="0" when hiddenState updates.
    Object.defineProperty(viewport!, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(viewport!, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(viewport!, "clientWidth", { configurable: true, value: 200 });
    Object.defineProperty(viewport!, "scrollWidth", { configurable: true, value: 200 });

    await act(async () => {
      fireEvent.scroll(viewport!);
    });

    expect(viewport?.hasAttribute("tabindex")).toBe(false);

    const scrollbar = container.querySelector('[data-slot="scroll-area-scrollbar"]');
    expect(scrollbar).not.toBeNull();
    expect(scrollbar?.getAttribute("aria-hidden")).toBe("true");
  });

  it("omits role, aria-roledescription, and tabindex on touch-primary devices when focusableViewport is false", async () => {
    mockTouchPrimary(true);
    const { container } = render(
      <ScrollArea focusableViewport={false}>
        <div>Menu items</div>
      </ScrollArea>,
    );

    await waitFor(() => {
      const root = container.querySelector('[data-slot="scroll-area"]');
      expect(root?.hasAttribute("role")).toBe(false);
      expect(root?.hasAttribute("aria-roledescription")).toBe(false);
    });

    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport?.hasAttribute("tabindex")).toBe(false);
  });
});

describe("DropdownContent and SelectContent ARIA tree", () => {
  it.each([false, true])(
    "renders AccountMenu without focusable or group scroll wrappers (touch=%s)",
    async (isTouch) => {
      mockTouchPrimary(isTouch);
      const user = userEvent.setup();
      render(
        <AccountMenu
          t={await translator("vaults", "en")}
          locale="en"
          user={session.user}
          organizations={[
            { id: "org-1", name: "Design studio", role: "owner" },
            { id: "org-2", name: "Product team", role: "admin" },
          ]}
          selectedId="org-1"
          onSelect={vi.fn()}
        />,
      );

      await user.click(
        screen.getByRole("button", { name: `Account menu for ${session.user.name}` }),
      );
      const menu = await screen.findByRole("menu");
      const items = [
        ...within(menu).getAllByRole("menuitemradio"),
        ...within(menu).getAllByRole("menuitem"),
      ];
      expect(items.length).toBeGreaterThanOrEqual(4);

      for (const item of items) {
        const intermediates = ancestorsBetween(item, menu);
        for (const el of intermediates) {
          expect(el.hasAttribute("tabindex")).toBe(false);
          expect(el.getAttribute("aria-roledescription")).toBeNull();
        }
      }

      const scrollArea = menu.querySelector('[data-slot="scroll-area"]');
      expect(scrollArea).not.toBeNull();
      expect(scrollArea?.getAttribute("role")).not.toBe("group");
      expect(scrollArea?.getAttribute("aria-roledescription")).toBeNull();
      expect(menu.querySelector('[role="group"][aria-roledescription="scroll area"]')).toBeNull();

      // Verify arrow-key navigation moves focus across enabled menu items.
      await user.keyboard("{ArrowDown}");
      const firstFocused = document.activeElement;
      expect(firstFocused).not.toBeNull();
      expect(items).toContain(firstFocused);

      await user.keyboard("{ArrowDown}");
      const secondFocused = document.activeElement;
      expect(secondFocused).not.toBe(firstFocused);
      expect(items).toContain(secondFocused);
    },
  );

  it("supports arrow-key navigation in VaultActions", async () => {
    mockTouchPrimary(false);
    const user = userEvent.setup();
    render(
      <VaultActions
        name="Personal notes"
        t={await translator("vaults", "en")}
        disabled={false}
        onCopyId={vi.fn()}
        onCopyCliCommand={vi.fn()}
        onChangePassword={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Actions for Personal notes" }));
    const menu = await screen.findByRole("menu");
    const deleteItem = within(menu).getByRole("menuitem", { name: "Delete" });

    for (const el of ancestorsBetween(deleteItem, menu)) {
      expect(el.hasAttribute("tabindex")).toBe(false);
    }

    const expected = ["Copy vault ID", "Copy CLI command", "Change vault password", "Delete"].map(
      (name) => within(menu).getByRole("menuitem", { name }),
    );
    const first = expected[0];
    if (document.activeElement !== first) {
      await user.keyboard("{ArrowDown}");
    }
    expect(document.activeElement).toBe(first);
    for (const item of expected.slice(1)) {
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(item);
    }
  });

  it.each([false, true])(
    "renders SelectContent without focusable or group scroll wrappers (touch=%s)",
    async (isTouch) => {
      mockTouchPrimary(isTouch);
      const user = userEvent.setup();
      render(
        <Select defaultValue="one">
          <SelectTrigger aria-label="Choose option" />
          <SelectContent>
            <SelectItem value="one" index={0}>
              One
            </SelectItem>
            <SelectItem value="two" index={1}>
              Two
            </SelectItem>
          </SelectContent>
        </Select>,
      );

      await user.click(screen.getByRole("combobox", { name: "Choose option" }));
      const listbox = await screen.findByRole("listbox");
      const options = within(listbox).getAllByRole("option");
      expect(options).toHaveLength(2);

      const scrollArea =
        listbox.closest('[data-slot="scroll-area"]') ??
        listbox.querySelector('[data-slot="scroll-area"]');
      expect(scrollArea).not.toBeNull();
      expect(scrollArea?.getAttribute("role")).not.toBe("group");
      expect(scrollArea?.getAttribute("aria-roledescription")).toBeNull();

      const viewport = scrollArea?.querySelector('[data-slot="scroll-area-viewport"]');
      expect(viewport).not.toBeNull();
      expect(viewport?.hasAttribute("tabindex")).toBe(false);
    },
  );
});
