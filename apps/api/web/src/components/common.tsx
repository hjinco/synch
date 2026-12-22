import {
  createContext,
  useContext,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { AppLink } from "./app-link";
import { Banner, BannerDescription } from "./ui/banner";
import { Dialog, DialogContent } from "./ui/dialog";
import { Skeleton } from "./ui/skeleton";
import { Button, type ButtonProps } from "./ui/button";
import { FluidHoverHighlight } from "./ui/fluid-hover-highlight";
import {
  useFluidHover,
  useFluidHoverSelect,
  useRegisterFluidHoverItem,
  type FluidHoverActiveStore,
} from "@/hooks/use-fluid-hover";
import { cn } from "@/lib/utils";
import { fontWeights } from "@/lib/font-weight";
import { useShape } from "@/lib/shape-context";
import { useSize } from "@/lib/size-context";

export function Brand({
  className,
  showIcon = true,
  href,
}: {
  className?: string;
  showIcon?: boolean;
  href?: string;
}) {
  const size = useSize();
  const linkClassName = cn(
    "group inline-flex w-fit items-center gap-2 text-foreground transition-opacity duration-150 hover:opacity-80",
    className,
  );
  const content = (
    <>
      {showIcon && (
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0 text-foreground"
        >
          <rect
            x="1.75"
            y="4.25"
            width="8.5"
            height="8.5"
            rx="2.25"
            stroke="currentColor"
            strokeWidth="1.4"
            className="opacity-55"
          />
          <rect
            x="5.75"
            y="2.75"
            width="8.5"
            height="8.5"
            rx="2.25"
            fill="var(--background)"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <circle cx="10" cy="7" r="1.25" fill="currentColor" />
        </svg>
      )}
      <span
        className={cn(
          size.type.subtitle,
          "tracking-[-0.02em] text-foreground",
        )}
        style={{ fontVariationSettings: fontWeights.semibold }}
      >
        Synch
      </span>
    </>
  );

  if (href) {
    return (
      <AppLink href={href} className={linkClassName}>
        {content}
      </AppLink>
    );
  }

  return (
    <a href="https://synch.run/" className={linkClassName}>
      {content}
    </a>
  );
}

export function PageHeader({ title, showIcon }: { title: string; showIcon?: boolean }) {
  return (
    <header className="mb-5 grid justify-items-start gap-3">
      <Brand showIcon={showIcon} />
      <h1 className="min-w-0 text-xl leading-tight font-semibold tracking-tight wrap-anywhere sm:text-2xl">{title}</h1>
    </header>
  );
}

interface FluidListContextValue {
  registerItem: (index: number, element: HTMLElement | null) => void;
  activeStore: FluidHoverActiveStore;
}

const FluidListContext = createContext<FluidListContextValue | null>(null);

export function FluidList({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const shape = useShape();
  const hover = useFluidHover(containerRef, { gapClick: false });
  const ctx = useMemo(
    () => ({ registerItem: hover.registerItem, activeStore: hover.activeStore }),
    [hover.registerItem, hover.activeStore],
  );

  return (
    <FluidListContext.Provider value={ctx}>
      <div
        ref={containerRef}
        className={cn("relative flex flex-col gap-0.5", className)}
        onMouseEnter={hover.handlers.onMouseEnter}
        onMouseMove={hover.handlers.onMouseMove}
        onMouseLeave={hover.handlers.onMouseLeave}
        onClick={hover.handlers.onClick}
      >
        <FluidHoverHighlight hover={hover} className={shape.bg} />
        {children}
      </div>
    </FluidListContext.Provider>
  );
}

export function useFluidListItem(index: number) {
  const ctx = useContext(FluidListContext);
  const ref = useRef<HTMLDivElement>(null);
  useRegisterFluidHoverItem(ctx?.registerItem, index, ref);
  const isActive = useFluidHoverSelect(
    ctx?.activeStore,
    (activeIndex) => activeIndex === index,
  );
  return { ref, isActive };
}

export function Spinner({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("shrink-0 text-muted-foreground", className)}
    >
      <g className="origin-center [transform-box:fill-box] animate-[spinner-turn_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:[animation-duration:2s]">
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          pathLength="100"
          transform="rotate(-90 8 8)"
          className="animate-[spinner-breathe_1s_cubic-bezier(0.65,0,0.35,1)_infinite] motion-reduce:[animation-duration:2s]"
        />
      </g>
    </svg>
  );
}

export interface StatusValue {
  message: string;
  tone?: "error" | "success";
}

export const COLLAPSED_LIVE_REGION_CLASS =
  "pointer-events-none absolute m-0 h-0 w-0 overflow-hidden p-0";

export function Status({
  message,
  tone,
  id = "status",
}: StatusValue & { id?: string }) {
  const isError = Boolean(message) && tone === "error";
  const isPolite = Boolean(message) && tone !== "error";

  const banner = message ? (
    <Banner
      id={id}
      status={tone ?? "info"}
      contrast={tone ? "high" : "low"}
      role="none"
      data-kind={tone ?? "info"}
    >
      <BannerDescription>{message}</BannerDescription>
    </Banner>
  ) : null;

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className={isPolite ? "w-full" : COLLAPSED_LIVE_REGION_CLASS}
      >
        {isPolite ? banner : null}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className={isError ? "w-full" : COLLAPSED_LIVE_REGION_CLASS}
      >
        {isError ? banner : null}
      </div>
    </>
  );
}

export function Modal({
  id,
  title,
  busy,
  onClose,
  children,
}: {
  id: string;
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        id={id}
        size="lg"
        aria-label={title}
        showCloseButton={!busy}
        className="max-h-[90dvh] overflow-y-auto"
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function BusyButton({
  busy = false,
  ...props
}: ButtonProps & { busy?: boolean }) {
  return <Button {...props} loading={busy} aria-busy={busy} />;
}

export function LoadingSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div
      className="grid gap-3 p-3 sm:p-4"
      aria-hidden="true"
    >
      <div className="flex items-center justify-between gap-4">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-7 w-24" />
      </div>
      <div className="grid gap-2 pt-1">
        {Array.from({ length: rows }, (_, row) => (
          <div
            key={row}
            className="flex items-center gap-3 px-2 py-2"
          >
            <Skeleton className="size-7 shrink-0" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-4 w-44 max-w-full" />
              <Skeleton className="h-3 w-28" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
