import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { useExitFallback, usePopupExit, type PopupExitActions } from "./use-popup-exit";
import { exitFallbackMs, spring } from "@/lib/springs";

describe("usePopupExit", () => {
  it("prevents unmount on close, lowers rootOpen, and notifies setOpen once", () => {
    const setOpen = vi.fn();
    const { result } = renderHook(({ open }) => usePopupExit(open, setOpen), {
      initialProps: { open: true },
    });

    expect(result.current.rootOpen).toBe(true);

    const preventUnmountOnClose = vi.fn();
    act(() => {
      result.current.onOpenChange(false, { preventUnmountOnClose });
    });

    expect(preventUnmountOnClose).toHaveBeenCalledTimes(1);
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(setOpen).toHaveBeenCalledTimes(1);
    // open prop is still true until the consumer updates it, so rootOpen stays open || false === true.
    expect(result.current.rootOpen).toBe(true);
  });

  it("replays programmatic close through actionsRef.close() without double-reporting setOpen", () => {
    const setOpen = vi.fn();
    const unmount = vi.fn();
    const close = vi.fn();

    const { result, rerender } = renderHook(
      ({ open }) => usePopupExit(open, setOpen),
      { initialProps: { open: true } }
    );

    result.current.actionsRef.current = { unmount, close };

    rerender({ open: false });

    expect(close).toHaveBeenCalledTimes(1);
    expect(result.current.rootOpen).toBe(true);

    // Base UI replays onOpenChange(false, details) from actionsRef.close().
    const preventUnmountOnClose = vi.fn();
    act(() => {
      result.current.onOpenChange(false, { preventUnmountOnClose });
    });

    expect(preventUnmountOnClose).toHaveBeenCalledTimes(1);
    expect(result.current.rootOpen).toBe(false);
    // open was already false, so setOpen is not called again.
    expect(setOpen).not.toHaveBeenCalled();
  });

  it("closes rootOpen immediately when programmatic close happens with null actionsRef", () => {
    const setOpen = vi.fn();
    const { result, rerender } = renderHook(
      ({ open }) => usePopupExit(open, setOpen),
      { initialProps: { open: true } }
    );

    expect(result.current.actionsRef.current).toBeNull();

    rerender({ open: false });

    expect(result.current.rootOpen).toBe(false);
    expect(setOpen).not.toHaveBeenCalled();
  });

  it("re-syncs rootOpen to true when open transitions from false to true", () => {
    const setOpen = vi.fn();
    const { result, rerender } = renderHook(
      ({ open }) => usePopupExit(open, setOpen),
      { initialProps: { open: false } }
    );

    expect(result.current.rootOpen).toBe(false);
    rerender({ open: true });
    expect(result.current.rootOpen).toBe(true);
  });
});

describe("useExitFallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["spring.slow", spring.slow],
    ["spring.fast", spring.fast],
  ] as const)(
    "calls actionsRef.current.unmount() after exitFallbackMs(%s) when closed",
    (_label, tier) => {
      const unmount = vi.fn();
      const actionsRef = {
        current: { unmount, close: vi.fn() } as PopupExitActions | null,
      };

      const { rerender } = renderHook(
        ({ open }) => useExitFallback(open, actionsRef, tier),
        { initialProps: { open: true } }
      );

      vi.advanceTimersByTime(1000);
      expect(unmount).not.toHaveBeenCalled();

      rerender({ open: false });

      const delay = exitFallbackMs(tier);
      vi.advanceTimersByTime(delay - 1);
      expect(unmount).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(unmount).toHaveBeenCalledTimes(1);
    }
  );

  it("cancels the fallback timer if reopened or unmounted before expiry", () => {
    const unmount = vi.fn();
    const actionsRef = {
      current: { unmount, close: vi.fn() } as PopupExitActions | null,
    };

    const { rerender, unmount: unmountHook } = renderHook(
      ({ open }) => useExitFallback(open, actionsRef, spring.fast),
      { initialProps: { open: false } }
    );

    vi.advanceTimersByTime(exitFallbackMs(spring.fast) - 20);
    rerender({ open: true });
    vi.advanceTimersByTime(500);
    expect(unmount).not.toHaveBeenCalled();

    rerender({ open: false });
    vi.advanceTimersByTime(exitFallbackMs(spring.fast) - 20);
    unmountHook();
    vi.advanceTimersByTime(500);
    expect(unmount).not.toHaveBeenCalled();
  });

  it("handles undefined actionsRef safely", () => {
    renderHook(() => useExitFallback(false, undefined, spring.slow));
    expect(() => vi.advanceTimersByTime(exitFallbackMs(spring.slow))).not.toThrow();
  });
});
