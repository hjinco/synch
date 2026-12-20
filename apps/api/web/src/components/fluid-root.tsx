import type { ReactNode } from "react";
import { MotionConfig } from "motion/react";
import { ShapeProvider } from "@/lib/shape-context";
import { SizeProvider, typeClass, type SizeVariant } from "@/lib/size-context";

export function bodyClassName(size: SizeVariant = "compact") {
  return `flex min-h-dvh flex-col bg-background font-sans ${typeClass("body", size)} text-foreground antialiased`;
}

export function FluidRoot({
  children,
  size = "compact",
}: {
  children: ReactNode;
  size?: SizeVariant;
}) {
  return (
    <MotionConfig reducedMotion="user">
      <ShapeProvider defaultShape="rounded">
        <SizeProvider size={size}>{children}</SizeProvider>
      </ShapeProvider>
    </MotionConfig>
  );
}
