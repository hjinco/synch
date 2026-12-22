"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { exitFallbackMs } from "@/lib/springs";

export interface PopupExitActions {
  unmount: () => void;
  close: () => void;
}

// Base UI unmounts a closing popup once the animations it can detect on the
// popup element end. It misses the Motion exit spring, which it cuts.
// A close that calls preventUnmountOnClose() in onOpenChange stays mounted
// until the content calls actionsRef.unmount(). A close made by setting
// `open` never reaches onOpenChange, so the root stays open until that close
// is replayed through actionsRef.close(), which does.
export function usePopupExit<TActions extends PopupExitActions = PopupExitActions>(
  open: boolean,
  setOpen: (open: boolean) => void
) {
  const actionsRef = useRef<TActions | null>(null);
  const [rootOpen, setRootOpen] = useState(open);
  if (open && !rootOpen) setRootOpen(true);
  useLayoutEffect(() => {
    if (open || !rootOpen) return;
    // The root fills actionsRef before this effect runs; without it, close
    // straight away rather than stay open.
    if (actionsRef.current) actionsRef.current.close();
    else setRootOpen(false);
  }, [open, rootOpen]);
  const onOpenChange = (
    next: boolean,
    details: { preventUnmountOnClose: () => void }
  ) => {
    if (!next) {
      details.preventUnmountOnClose();
      setRootOpen(false);
    }
    // A replayed close finds `open` already false: nothing to report.
    if (next !== open) setOpen(next);
  };
  return { actionsRef, rootOpen: open || rootOpen, onOpenChange };
}

// Release Base UI's deferred unmount once the exit tween has played.
// onAnimationComplete on the motion.div is the primary signal; this timeout
// is a fallback for throttled/background tabs where rAF-driven animation
// callbacks can stall.
export function useExitFallback(
  open: boolean,
  actionsRef: RefObject<Pick<PopupExitActions, "unmount"> | null> | undefined,
  tier: { exit: { duration: number } }
) {
  useEffect(() => {
    if (open) return;
    const id = setTimeout(
      () => actionsRef?.current?.unmount(),
      exitFallbackMs(tier)
    );
    return () => clearTimeout(id);
  }, [open, actionsRef, tier]);
}
