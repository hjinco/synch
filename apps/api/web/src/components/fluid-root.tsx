import type { ReactNode } from "react";
import { MotionConfig } from "motion/react";
import { ShapeProvider } from "@/lib/shape-context";
import { SizeProvider } from "@/lib/size-context";

export const bodyClassName =
  "flex min-h-dvh flex-col bg-background font-sans text-[length:var(--fs-body-compact,12px)] leading-[var(--lh-body-compact,18px)] text-foreground antialiased";

export function FluidRoot({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <ShapeProvider defaultShape="rounded">
        <SizeProvider size="compact">{children}</SizeProvider>
      </ShapeProvider>
    </MotionConfig>
  );
}
