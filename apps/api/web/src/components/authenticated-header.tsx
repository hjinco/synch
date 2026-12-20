import type { ReactNode } from "react";
import { ArrowUpRight, Building02 } from "@untitledui/icons";
import { AccountMenu } from "./account-menu";
import { AppLink } from "./app-link";
import { Brand } from "./common";
import type { AccountTranslator } from "./delete-account-dialog";
import { Button } from "./ui/button";
import {
  DropdownContent,
  DropdownLabel,
  DropdownMenu,
  DropdownTrigger,
} from "./ui/dropdown";
import { MenuItem } from "./ui/menu-item";
import { fontWeights } from "@/lib/font-weight";
import { icons } from "@/lib/icons";
import { useShape } from "@/lib/shape-context";
import { typeClass } from "@/lib/size-context";
import { cn } from "@/lib/utils";
import type { User } from "../lib/api";
import { localUrl } from "../lib/navigation";
import {
  organizationVaultsPath,
  safeLocalizedBillingUrl,
  type OrganizationSummary,
} from "../lib/organizations";

export type AuthenticatedRoute = "vaults" | "organizations" | "invitations" | "device";

export type AuthenticatedHeaderTranslator = AccountTranslator &
  ((
    key:
      | "signedIn"
      | "signOut"
      | "unableToSignOut"
      | "organization"
      | "navPrimary"
      | "navVaults"
      | "navOrganization"
      | "navBilling",
  ) => string);

export function AuthenticatedHeader({
  activeRoute,
  locale,
  t,
  user = null,
  disabled = false,
  organizations = [],
  selectedOrganizationId = null,
  activeOrganization = null,
  onSelectOrganization,
  showOrganizationLink = true,
  settings,
  onDeletionOpenChange,
  rightSlot,
}: {
  activeRoute: AuthenticatedRoute;
  locale: string;
  t: AuthenticatedHeaderTranslator;
  user?: User | null;
  disabled?: boolean;
  organizations?: OrganizationSummary[];
  selectedOrganizationId?: string | null;
  activeOrganization?: OrganizationSummary | null;
  onSelectOrganization?: (organizationId: string) => void;
  showOrganizationLink?: boolean;
  settings?: { label: string; open: () => void };
  onDeletionOpenChange?: (open: boolean) => void;
  rightSlot?: ReactNode;
}) {
  const shape = useShape();
  const resolvedOrganization =
    activeOrganization ??
    organizations.find((item) => item.id === selectedOrganizationId) ??
    null;

  const brandHref = localUrl("/vaults", locale);
  const vaultsHref = localUrl(
    resolvedOrganization ? organizationVaultsPath(resolvedOrganization.id) : "/vaults",
    locale,
  );
  const organizationHref = localUrl(
    "/organizations",
    locale,
    resolvedOrganization ? { organizationId: resolvedOrganization.id } : {},
  );
  const billingHref = resolvedOrganization?.sharing?.enabled
    ? safeLocalizedBillingUrl(resolvedOrganization.billingUrl, locale)
    : null;

  const canSwitchOrganizations =
    Boolean(onSelectOrganization) &&
    (organizations.length > 1 || (organizations.length > 0 && !resolvedOrganization));
  const showOrganizationPill = Boolean(resolvedOrganization) || canSwitchOrganizations;
  const checkedIndex = organizations.findIndex((item) => item.id === selectedOrganizationId);

  const navLinkClass = (active: boolean) =>
    cn(
      shape.button,
      typeClass("body", "compact"),
      "inline-flex h-7 items-center gap-1 px-2.5 whitespace-nowrap transition-colors duration-80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]",
      active
        ? "bg-active text-foreground"
        : "text-muted-foreground hover:bg-hover hover:text-foreground",
    );

  return (
    <header className="w-full border-b border-border/80 bg-background">
      <div className="flex min-h-14 w-full flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:flex-nowrap sm:gap-x-4 sm:px-6">
        <div className="order-1 flex min-w-0 items-center">
          <Brand href={brandHref} className="shrink-0" />
          <div aria-hidden="true" className="mx-3 h-4 w-px shrink-0 bg-border sm:mx-4" />

          {showOrganizationPill && (
            <div className="flex min-w-0 items-center">
              {canSwitchOrganizations && onSelectOrganization ? (
                <DropdownMenu disabled={disabled}>
                  <DropdownTrigger
                    render={
                      <Button
                        variant="tertiary"
                        size="compact"
                        trailingIcon={icons["chevron-down"]}
                        className="max-w-44 sm:max-w-56"
                      />
                    }
                  >
                    <span className="truncate">
                      {resolvedOrganization?.name ?? t("organization")}
                    </span>
                  </DropdownTrigger>
                  <DropdownContent
                    align="start"
                    className="w-max min-w-44 max-w-[min(16rem,var(--available-width))]"
                    checkedIndex={checkedIndex >= 0 ? checkedIndex : undefined}
                  >
                    <DropdownLabel>{t("organization")}</DropdownLabel>
                    {organizations.map((item, index) => (
                      <MenuItem
                        key={item.id}
                        index={index}
                        icon={Building02}
                        label={item.name}
                        checked={item.id === selectedOrganizationId}
                        onSelect={() => {
                          if (item.id !== selectedOrganizationId) onSelectOrganization(item.id);
                        }}
                      />
                    ))}
                  </DropdownContent>
                </DropdownMenu>
              ) : (
                resolvedOrganization && (
                  <span
                    className={cn(
                      shape.button,
                      typeClass("body", "compact"),
                      "inline-flex h-7 max-w-44 items-center border border-border bg-muted/40 px-2.5 text-foreground sm:max-w-56",
                    )}
                    style={{ fontVariationSettings: fontWeights.semibold }}
                    title={resolvedOrganization.name}
                  >
                    <span className="truncate">{resolvedOrganization.name}</span>
                  </span>
                )
              )}
            </div>
          )}
        </div>

        <nav
          aria-label={t("navPrimary")}
          className="order-3 flex w-full flex-wrap items-center gap-1 sm:order-2 sm:w-auto"
        >
          <AppLink
            id={activeRoute === "organizations" ? "vaults-link" : undefined}
            href={vaultsHref}
            aria-current={activeRoute === "vaults" ? "page" : undefined}
            className={navLinkClass(activeRoute === "vaults")}
            style={
              activeRoute === "vaults"
                ? { fontVariationSettings: fontWeights.semibold }
                : undefined
            }
          >
            {t("navVaults")}
          </AppLink>
          {showOrganizationLink && (
            <AppLink
              href={organizationHref}
              aria-current={activeRoute === "organizations" ? "page" : undefined}
              className={navLinkClass(activeRoute === "organizations")}
              style={
                activeRoute === "organizations"
                  ? { fontVariationSettings: fontWeights.semibold }
                  : undefined
              }
            >
              {t("navOrganization")}
            </AppLink>
          )}
          {billingHref && (
            <a href={billingHref} className={navLinkClass(false)}>
              <span>{t("navBilling")}</span>
              <ArrowUpRight
                width={13}
                height={13}
                strokeWidth={1.75}
                className="shrink-0 opacity-70"
                aria-hidden="true"
              />
            </a>
          )}
        </nav>

        {(rightSlot || user) && (
          <div className="order-2 ms-auto flex min-w-0 shrink-0 items-center gap-2 sm:order-3">
            {rightSlot ??
              (user && (
                <AccountMenu
                  user={user}
                  t={t}
                  locale={locale}
                  disabled={disabled}
                  organizations={organizations}
                  selectedId={selectedOrganizationId}
                  onSelect={onSelectOrganization ?? (() => {})}
                  settings={settings}
                  onDeletionOpenChange={onDeletionOpenChange}
                />
              ))}
          </div>
        )}
      </div>
    </header>
  );
}
