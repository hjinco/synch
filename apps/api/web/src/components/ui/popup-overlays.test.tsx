import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
  AnimatedCheckmark,
  PopupMotionWrapper,
  SelectionOverlay,
} from "./popup-overlays";
import { DropdownContent, DropdownMenu, DropdownTrigger } from "./dropdown";
import { DropdownContext, MenuItem } from "./menu-item";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select";
import { popupMotionClass } from "@/lib/popup";
import { exitFallbackMs, spring } from "@/lib/springs";
import type { FluidHoverActiveStore } from "@/hooks/use-fluid-hover";

function createStaticActiveStore(initial: number | null = null): FluidHoverActiveStore {
  return {
    get: () => initial,
    subscribe: () => () => {},
  };
}

function flushAnimationFrames(count = 3) {
  for (let i = 0; i < count; i++) {
    vi.advanceTimersByTime(20);
  }
}

describe("PopupMotionWrapper", () => {
  it("applies popupMotionClass and renders children", () => {
    const actionsRef = { current: { unmount: vi.fn() } };
    const { container } = render(
      <PopupMotionWrapper open actionsRef={actionsRef}>
        <div>Popup body</div>
      </PopupMotionWrapper>
    );

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toBe(popupMotionClass);
    expect(screen.getByText("Popup body")).toBeTruthy();
  });
});

describe("SelectionOverlay", () => {
  it("renders nothing when rect is null or undefined", () => {
    const { container, rerender } = render(<SelectionOverlay rect={null} />);
    expect(container.firstElementChild).toBeNull();

    rerender(<SelectionOverlay rect={undefined} />);
    expect(container.firstElementChild).toBeNull();
  });

  it("renders the active background overlay with custom className when rect is provided", () => {
    const { container } = render(
      <SelectionOverlay
        rect={{ top: 10, left: 4, width: 120, height: 32 }}
        className="rounded-md"
      />
    );

    const overlay = container.firstElementChild as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.className).toContain("absolute");
    expect(overlay.className).toContain("bg-active");
    expect(overlay.className).toContain("pointer-events-none");
    expect(overlay.className).toContain("rounded-md");
  });
});

describe("AnimatedCheckmark", () => {
  it("renders nothing when unchecked and renders the checkmark SVG when checked", () => {
    const { container, rerender } = render(
      <AnimatedCheckmark checked={false} size={16} className="shrink-0" />
    );
    expect(container.querySelector("svg")).toBeNull();

    rerender(<AnimatedCheckmark checked size={16} className="shrink-0" />);
    const svg = container.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("width")).toBe("16");
    expect(svg?.getAttribute("height")).toBe("16");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.getAttribute("class")).toContain("text-foreground");
    expect(svg?.getAttribute("class")).toContain("shrink-0");
    expect(svg?.querySelector("path")?.getAttribute("d")).toBe("M4 12L9 17L20 6");
  });
});

describe("MenuItem checkmark", () => {
  it("renders AnimatedCheckmark with shrink-0 only when checked", () => {
    const ctx = {
      registerItem: vi.fn(),
      activeStore: createStaticActiveStore(),
      checkedIndex: 0,
    };

    const { rerender } = render(
      <DropdownContext.Provider value={ctx}>
        <MenuItem index={0} label="Alpha" checked />
        <MenuItem index={1} label="Beta" checked={false} />
      </DropdownContext.Provider>
    );

    const alpha = screen.getByRole("menuitemradio", { name: "Alpha" });
    const beta = screen.getByRole("menuitemradio", { name: "Beta" });
    const alphaSvg = alpha.querySelector("svg");
    expect(alphaSvg).toBeTruthy();
    expect(alphaSvg?.getAttribute("class")).toContain("shrink-0");
    expect(alphaSvg?.querySelector("path")?.getAttribute("d")).toBe("M4 12L9 17L20 6");
    expect(beta.querySelector("svg")).toBeNull();

    rerender(
      <DropdownContext.Provider value={ctx}>
        <MenuItem index={0} label="Alpha" checked={false} />
        <MenuItem index={1} label="Beta" checked />
      </DropdownContext.Provider>
    );
    expect(beta.querySelector("svg")?.getAttribute("class")).toContain("shrink-0");
  });
});

function mockItemLayout() {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(160);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(36);
}

describe("Dropdown deferred unmount and selection overlay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defers unmount on programmatic close and releases after spring.fast fallback", () => {
    vi.useFakeTimers();
    mockItemLayout();

    const { rerender } = render(
      <DropdownMenu open>
        <DropdownTrigger>Open menu</DropdownTrigger>
        <DropdownContent checkedIndex={0}>
          <MenuItem index={0} label="First" checked />
          <MenuItem index={1} label="Second" checked={false} />
        </DropdownContent>
      </DropdownMenu>
    );

    act(() => {
      flushAnimationFrames();
    });

    const firstItem = screen.getByRole("menuitemradio", { name: "First" });
    expect(firstItem.querySelector("svg")?.getAttribute("class")).toContain("shrink-0");
    expect(document.body.querySelector(".bg-active.pointer-events-none")).toBeTruthy();

    // Closing via controlled `open` holds Base UI's unmount until the exit fallback fires.
    rerender(
      <DropdownMenu open={false}>
        <DropdownTrigger>Open menu</DropdownTrigger>
        <DropdownContent checkedIndex={0}>
          <MenuItem index={0} label="First" checked />
          <MenuItem index={1} label="Second" checked={false} />
        </DropdownContent>
      </DropdownMenu>
    );

    expect(screen.queryByRole("menuitemradio", { name: "First" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(exitFallbackMs(spring.fast) - 1);
    });
    expect(screen.queryByRole("menuitemradio", { name: "First" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole("menuitemradio", { name: "First" })).toBeNull();
  });
});

describe("Select deferred unmount, selectionAckMs, and selection overlay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delays item-press close by 300ms, tears down SelectionOverlay on close, and keeps fixed-width checkmark span", () => {
    vi.useFakeTimers();
    mockItemLayout();
    const onValueChange = vi.fn();

    render(
      <Select defaultValue="a" onValueChange={onValueChange}>
        <SelectTrigger aria-label="Letter" />
        <SelectContent>
          <SelectItem index={0} value="a">
            Alpha
          </SelectItem>
          <SelectItem index={1} value="b">
            Beta
          </SelectItem>
        </SelectContent>
      </Select>
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Letter" }));
    act(() => {
      flushAnimationFrames(4);
    });

    const alphaOption = screen.getByRole("option", { name: "Alpha" });
    const betaOption = screen.getByRole("option", { name: "Beta" });

    // SelectItem wraps AnimatedCheckmark in a fixed-width shrink-0 span, not shrink-0 on the svg.
    const checkSvg = alphaOption.querySelector("svg");
    expect(checkSvg).toBeTruthy();
    expect(checkSvg?.getAttribute("class")).not.toContain("shrink-0");
    expect(checkSvg?.parentElement?.tagName).toBe("SPAN");
    expect(checkSvg?.parentElement?.className).toContain("shrink-0");
    expect(checkSvg?.querySelector("path")?.getAttribute("d")).toBe("M4 12L9 17L20 6");

    // SelectionOverlay renders while open and measured.
    expect(document.body.querySelector(".bg-active.pointer-events-none")).toBeTruthy();

    // Picking an item keeps the popup open for 300ms (selectionAckMs).
    fireEvent.pointerDown(betaOption);
    fireEvent.mouseUp(betaOption);
    fireEvent.click(betaOption);
    expect(onValueChange).toHaveBeenCalledWith("b");

    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(screen.queryByRole("option", { name: "Beta" })).toBeTruthy();
    expect(document.body.querySelector(".bg-active.pointer-events-none")).toBeTruthy();

    // At 300ms, open becomes false: SelectionOverlay tears down immediately,
    // while popup remains mounted for the exit animation until exitFallbackMs(spring.fast).
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.body.querySelector(".bg-active.pointer-events-none")).toBeNull();
    expect(screen.queryByRole("option", { name: "Beta" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(exitFallbackMs(spring.fast));
    });
    expect(screen.queryByRole("option", { name: "Beta" })).toBeNull();
  });

  it("closes immediately on Escape without the 300ms selectionAckMs delay", () => {
    vi.useFakeTimers();

    render(
      <Select defaultValue="a">
        <SelectTrigger aria-label="Letter" />
        <SelectContent>
          <SelectItem index={0} value="a">
            Alpha
          </SelectItem>
          <SelectItem index={1} value="b">
            Beta
          </SelectItem>
        </SelectContent>
      </Select>
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Letter" }));
    act(() => {
      flushAnimationFrames(4);
    });
    expect(screen.getByRole("option", { name: "Alpha" })).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    // SelectionOverlay tears down immediately on Escape (no 300ms wait).
    expect(document.body.querySelector(".bg-active.pointer-events-none")).toBeNull();

    // Unmounts after exitFallbackMs(spring.fast) (160ms), well before 300ms.
    act(() => {
      vi.advanceTimersByTime(exitFallbackMs(spring.fast));
    });
    expect(screen.queryByRole("option", { name: "Alpha" })).toBeNull();
  });
});
