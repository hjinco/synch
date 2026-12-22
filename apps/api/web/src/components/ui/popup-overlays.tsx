"use client";

import type { ReactNode, RefObject } from "react";
import { motion, AnimatePresence } from "motion/react";
import type { ItemRect } from "@/hooks/use-fluid-hover";
import type { PopupExitActions } from "@/hooks/use-popup-exit";
import { popupMotionClass } from "@/lib/popup";
import { spring } from "@/lib/springs";
import { cn } from "@/lib/utils";

export interface PopupMotionWrapperProps {
  open: boolean;
  actionsRef: RefObject<Pick<PopupExitActions, "unmount"> | null>;
  children: ReactNode;
}

export function PopupMotionWrapper({
  open,
  actionsRef,
  children,
}: PopupMotionWrapperProps) {
  return (
    <motion.div
      className={popupMotionClass}
      initial={{ opacity: 0, y: "var(--popup-enter-y)", scaleY: 0.96 }}
      animate={
        open
          ? { opacity: 1, y: 0, scaleY: 1 }
          : { opacity: 0, y: "var(--popup-enter-y)", scaleY: 0.96 }
      }
      transition={open ? spring.fast : spring.fast.exit}
      // The close held Base UI's unmount (preventUnmountOnClose); release it once
      // the exit spring has finished so the close animation fully plays.
      onAnimationComplete={() => {
        if (!open) actionsRef.current?.unmount();
      }}
    >
      {children}
    </motion.div>
  );
}

export interface SelectionOverlayProps {
  rect: ItemRect | null | undefined;
  className?: string;
}

export function SelectionOverlay({ rect, className }: SelectionOverlayProps) {
  return (
    <AnimatePresence>
      {rect && (
        <motion.div
          className={cn("absolute bg-active pointer-events-none", className)}
          initial={false}
          animate={{
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
            opacity: 1,
          }}
          exit={{ opacity: 0, transition: spring.moderate.exit }}
          transition={{
            ...spring.moderate,
            opacity: { duration: 0.08 },
          }}
        />
      )}
    </AnimatePresence>
  );
}

export interface AnimatedCheckmarkProps {
  checked?: boolean;
  size: number;
  className?: string;
}

export function AnimatedCheckmark({
  checked,
  size,
  className,
}: AnimatedCheckmarkProps) {
  return (
    /* initial={false}: a row checked at mount shows the finished
       check instead of drawing it, so default selections don't
       animate on page load. */
    <AnimatePresence initial={false}>
      {checked && (
        <motion.svg
          key="check"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={cn("text-foreground", className)}
          initial={{ opacity: 1 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 1 }}
        >
          <motion.path
            d="M4 12L9 17L20 6"
            initial={{ pathLength: 0 }}
            animate={{
              pathLength: 1,
              transition: { duration: 0.08, ease: "easeOut" },
            }}
            exit={{
              pathLength: 0,
              transition: { duration: 0.04, ease: "easeIn" },
            }}
          />
        </motion.svg>
      )}
    </AnimatePresence>
  );
}
