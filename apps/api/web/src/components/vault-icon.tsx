import { Safe } from "@untitledui/icons";
import { cn } from "@/lib/utils";
import { useShape } from "@/lib/shape-context";
import { surfaceClasses } from "@/lib/surface-classes";
import { useSurface } from "@/lib/surface-context";

export function VaultIcon({
  active = false,
  tone = "default",
  size = "default",
}: {
  active?: boolean;
  tone?: "default" | "warning" | "danger";
  size?: "default" | "sm";
}) {
  const shape = useShape();
  const surface = useSurface();
  const vesselLevel = Math.min(surface + 1, 8);
  const compact = size === "sm";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center transition-colors duration-80",
        surfaceClasses(vesselLevel, 2),
        shape.item,
        compact ? "size-7" : "size-9",
        tone === "danger"
          ? "text-destructive"
          : tone === "warning"
            ? "text-[color:var(--warning)]"
            : active
              ? "text-foreground"
              : "text-muted-foreground",
      )}
    >
      <Safe
        width={compact ? 14 : 17}
        height={compact ? 14 : 17}
        strokeWidth={active ? 1.9 : 1.5}
      />
    </span>
  );
}
