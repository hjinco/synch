import {
  isUpgradeablePlan,
  localizedBillingUrl,
  type OrganizationSummary,
} from "../lib/organizations";
import { Building02, CreditCard01, LogOut01, Settings01, Trash01 } from "@untitledui/icons";
import {
  DropdownMenu,
  DropdownContent,
  DropdownTrigger,
  DropdownLabel,
} from "./ui/dropdown";
import { MenuItem } from "./ui/menu-item";
import { Button } from "./ui/button";
import { icons } from "../lib/icons";
import { cn } from "@/lib/utils";
import { fontWeights } from "@/lib/font-weight";
import { surfaceClasses } from "@/lib/surface-classes";
import { typeClass } from "@/lib/size-context";
import { ApiError, signOut, type User } from "../lib/api";
import { useEffect, useState } from "react";
import { signIn } from "../lib/navigation";
import { Status } from "./common";
import { DeleteAccountDialog, type AccountTranslator } from "./delete-account-dialog";
import { resumeDeletion } from "../lib/account-deletion";

export function AccountMenu({
  user,
  t,
  locale,
  disabled = false,
  organizations,
  selectedId,
  onSelect,
  settings,
  onDeletionOpenChange,
}: {
  user: User;
  t: AccountTranslator & ((
    key: "signedIn" | "signOut" | "unableToSignOut" | "organization",
  ) => string);
  locale: string;
  disabled?: boolean;
  organizations: OrganizationSummary[];
  selectedId: string | null;
  onSelect: (organizationId: string) => void;
  settings?: { label: string; open: () => void };
  onDeletionOpenChange?: (open: boolean) => void;
}) {
  const [loggingOut, setLoggingOut] = useState(false);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const deleting = deletingUserId === user.id;
  useEffect(() => {
    if (!disabled && resumeDeletion(user.id)) setDeletingUserId(user.id);
  }, [disabled, user.id]);
  useEffect(() => {
    onDeletionOpenChange?.(deleting);
  }, [deleting, onDeletionOpenChange]);
  const [error, setError] = useState("");
  const busy = disabled || loggingOut;

  async function logout() {
    if (busy) return;
    setLoggingOut(true);
    setError("");
    try {
      await signOut(t("unableToSignOut"));
      signIn(locale);
    } catch (cause) {
      setError(
        cause instanceof ApiError ? cause.message : t("unableToSignOut"),
      );
      setLoggingOut(false);
    }
  }

  const name = user.name || user.email || t("signedIn");
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase() || "?";

  const choices = organizations.length === 1 && organizations[0].id === selectedId ? [] : organizations;
  const checked = choices.findIndex((item) => item.id === selectedId);
  const selectedOrganization = organizations.find((item) => item.id === selectedId);
  const billingHref = selectedOrganization?.billingUrl
    ? localizedBillingUrl(selectedOrganization.billingUrl, locale)
    : null;
  const billingLabel = isUpgradeablePlan(selectedOrganization?.plan)
    ? t("accountUpgrade")
    : t("accountManageBilling");
  const settingsIndex = choices.length;
  const billingIndex = settingsIndex + (settings ? 1 : 0);
  const signOutIndex = billingIndex + (billingHref ? 1 : 0);
  const deleteAccountIndex = signOutIndex + 1;

  return (
    <div className="ms-auto grid min-w-0 justify-items-end gap-2">
      <DropdownMenu disabled={busy}>
        <DropdownTrigger
          render={
            <Button
              variant="ghost"
              aria-label={t("accountMenu", { name })}
              trailingIcon={icons["chevron-down"]}
            />
          }
        >
          <span
            className={cn(
              surfaceClasses(3, 2),
              typeClass("caption", "compact"),
              "grid size-5 shrink-0 place-items-center rounded-full text-foreground",
            )}
            style={{ fontVariationSettings: fontWeights.semibold }}
            aria-hidden="true"
          >
            {initial}
          </span>
        </DropdownTrigger>
        <DropdownContent
          align="end"
          className="w-max min-w-36 max-w-[min(13rem,var(--available-width))]"
          checkedIndex={checked >= 0 ? checked : undefined}
        >
          <DropdownLabel className="mb-2 grid gap-0.5">
            <span className="truncate">{name}</span>
            {user.email && user.email !== name && (
              <span className="truncate">{user.email}</span>
            )}
          </DropdownLabel>
          {choices.length > 0 && (
            <DropdownLabel>{t("organization")}</DropdownLabel>
          )}
          {choices.map((item, index) => (
            <MenuItem
              key={item.id}
              index={index}
              icon={Building02}
              label={item.name}
              checked={item.id === selectedId}
              onSelect={() => {
                if (item.id !== selectedId) onSelect(item.id);
              }}
            />
          ))}
          {settings && (
            <MenuItem
              index={settingsIndex}
              icon={Settings01}
              label={settings.label}
              onSelect={settings.open}
            />
          )}
          {billingHref && (
            <MenuItem
              index={billingIndex}
              icon={CreditCard01}
              label={billingLabel}
              disabled={busy}
              onSelect={() => location.assign(billingHref)}
            />
          )}
          {(choices.length > 0 || settings || billingHref) && (
            <div className="mx-2 my-1 h-px bg-border" role="separator" />
          )}
          <MenuItem
            index={signOutIndex}
            icon={LogOut01}
            label={t("signOut")}
            disabled={busy}
            onSelect={() => void logout()}
          />
          <div className="mx-2 my-1 h-px bg-border" role="separator" />
          <MenuItem
            index={deleteAccountIndex}
            icon={Trash01}
            destructive
            label={t("deleteAccount")}
            disabled={busy}
            onSelect={() => setDeletingUserId(user.id)}
          />
        </DropdownContent>
      </DropdownMenu>
      <Status id="sign-out-error" message={error} tone="error" />
      {deleting && (
        <DeleteAccountDialog
          user={user}
          t={t}
          locale={locale}
          onClose={() => setDeletingUserId(null)}
        />
      )}
    </div>
  );
}
