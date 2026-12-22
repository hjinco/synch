import { ArrowRight } from "@untitledui/icons";
import type { ReactNode } from "react";
import { AppLink } from "@/components/app-link";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Brand } from "./common";

export function AuthFlowHeader({
  title,
  vaultsHref,
  vaultsLabel,
  actions,
  className,
}: {
  title: string;
  vaultsHref: string;
  vaultsLabel: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("mb-5 grid gap-3", className)}>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
        <Brand />
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
          {actions}
          <Button
            variant="ghost"
            size="compact"
            trailingIcon={ArrowRight}
            asChild
          >
            <AppLink href={vaultsHref}>{vaultsLabel}</AppLink>
          </Button>
        </div>
      </div>
      <h1 className="min-w-0 text-xl leading-tight font-semibold tracking-tight wrap-anywhere sm:text-2xl">
        {title}
      </h1>
    </header>
  );
}
