import { useCallback, useEffect, useState, type SubmitEvent } from "react";
import { ArrowUpRight, RefreshCw01 } from "@untitledui/icons";
import type {
  AccountDeletionStatus,
  DeletionOrganization,
} from "../../../src/server/modules/account/types";
import type english from "../locales/en.json";
import { ApiError, request, type User } from "../lib/api";
import { finishDeletion, reauthenticate, signInForDeletion } from "../lib/account-deletion";
import { localUrl } from "../lib/navigation";
import { localizedBillingUrl, organizationVaultsPath } from "../lib/organizations";
import { typeClass } from "../lib/size-context";
import { cn } from "../lib/utils";
import { BusyButton, Modal, Spinner, Status } from "./common";
import { Banner, BannerDescription } from "./ui/banner";
import { Button } from "./ui/button";
import { DialogFooter, DialogTitle } from "./ui/dialog";
import { Field, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

export type AccountTranslator = (
  key: keyof typeof english.account,
  params?: Record<string, string | number>,
) => string;

type Props = {
  user: User;
  locale: string;
  t: AccountTranslator;
  onClose: () => void;
};

function subscriptionRequirement(
  sub: NonNullable<DeletionOrganization["subscription"]>,
  t: AccountTranslator,
  locale: string,
) {
  const ending = sub.cancelAtPeriodEnd || sub.status === "canceled";
  const date = sub.periodEnd && new Date(sub.periodEnd);
  if (ending && date && date.getTime() > Date.now()) {
    return t("accountWaitForEnd", {
      date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
        date,
      ),
    });
  }
  if (!ending && (sub.status === "active" || sub.status === "trialing")) {
    return t("accountCancelSubscription");
  }
  return t("accountBillingUnsettled");
}

function requirements(org: DeletionOrganization, t: AccountTranslator, locale: string) {
  const items: { messages: string[]; label: string; href: string | null }[] = [];
  const vaults: string[] = [];
  const inProgress = org.deletingVaultCount - org.failedVaultCount;
  if (org.vaultCount) vaults.push(t("accountRemoveVaults", { count: org.vaultCount }));
  if (inProgress > 0) vaults.push(t("accountPurging", { count: inProgress }));
  if (org.failedVaultCount) vaults.push(t("accountPurgeFailed", { count: org.failedVaultCount }));
  if (vaults.length) {
    items.push({
      messages: vaults,
      label: t("accountManageVaults"),
      href: localUrl(organizationVaultsPath(org.id), locale),
    });
  }
  if (org.otherMemberCount) {
    items.push({
      messages: [t("accountRemoveMembers", { count: org.otherMemberCount })],
      label: t("accountManageMembers"),
      href: localUrl("/organizations", locale, { organizationId: org.id }),
    });
  }
  if (org.subscription) {
    items.push({
      messages: [subscriptionRequirement(org.subscription, t, locale)],
      label: t("accountManageBilling"),
      href: org.billingUrl ? localizedBillingUrl(org.billingUrl, locale) : null,
    });
  }
  return items;
}

export function DeleteAccountDialog({ user, t, locale, onClose }: Props) {
  const [status, setStatus] = useState<AccountDeletionStatus | null>(null);
  const [error, setError] = useState("");
  const [check, setCheck] = useState({ changed: false });
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const fallback = t("accountLoadFailed");
    void request<AccountDeletionStatus>("/v1/account/deletion", {
      fallback,
      signal: controller.signal,
      redirectUnauthorized: false,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (!data?.userId || !Array.isArray(data.organizations)) {
          setError(fallback);
          return;
        }
        if (data.userId !== user.id) {
          // Another tab switched accounts. Reload the header and organization list as well.
          location.reload();
          return;
        }
        setStatus(data);
        if (check.changed) setError(t("accountChanged"));
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          signInForDeletion(user.id, locale);
          return;
        }
        setError(fallback);
      });
    return () => controller.abort();
  }, [check, t, user.id, locale]);

  const reload = useCallback((changed = false) => {
    setStatus(null);
    setError("");
    setConfirmation("");
    setCheck({ changed });
  }, []);

  useEffect(() => {
    // Back from billing or sign-in can restore this dialog without remounting it.
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      setBusy(false);
      reload();
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, [reload]);

  const blockers =
    status?.organizations
      .map((org) => ({
        ...org,
        items: requirements(org, t, locale),
      }))
      .filter((org) => org.items.length) ?? [];
  const ready = status?.canDelete && confirmation.trim() === user.email;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      await request("/v1/account", {
        method: "DELETE",
        body: { confirmUserId: user.id, confirmEmail: confirmation.trim() },
        fallback: t("accountDeleteFailed"),
        redirectUnauthorized: false,
        expectedStatus: 204,
      });
      finishDeletion(user.id, locale);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        reload(true);
      } else if (cause instanceof ApiError && cause.status === 401) {
        setStatus(
          (previous) =>
            previous && { ...previous, requiresReauthentication: true, canDelete: false },
        );
        setConfirmation("");
      } else {
        setError(t("accountDeleteFailed"));
      }
      setBusy(false);
    }
  }

  async function signInAgain() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await reauthenticate(user.id, locale, t("accountLoginFailed"));
    } catch {
      setError(t("accountLoginFailed"));
      setBusy(false);
    }
  }

  return (
    <Modal id="delete-account-dialog" title={t("deleteAccount")} busy={busy} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <div className={cn(typeClass("body", "compact"), "mb-4 grid min-w-0 gap-3 wrap-anywhere")}>
          <div className="grid gap-1 pr-7">
            <DialogTitle>{t("deleteAccount")}</DialogTitle>
            <p id="delete-account-address" className="text-muted-foreground">
              {user.email}
            </p>
          </div>
          {!status && !error && (
            <p role="status" className="flex items-center gap-2">
              <Spinner /> {t("accountChecking")}
            </p>
          )}
          {blockers.length > 0 && (
            <>
              <p>{t("accountRequirements")}</p>
              {blockers.map(({ id, name, items }) => (
                <section className="grid gap-2" key={id}>
                  <h3 className="font-medium" id={`delete-account-org-${id}`}>
                    {name}
                  </h3>
                  <ul className="divide-y divide-border rounded-xl border border-border px-3">
                    {items.map(({ messages, label, href }) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 py-2"
                        key={label}
                      >
                        <div className="grid min-w-0 flex-1 basis-48 gap-1">
                          {messages.map((message) => (
                            <p key={message}>{message}</p>
                          ))}
                        </div>
                        {href && (
                          <Button
                            variant="tertiary"
                            size="compact"
                            trailingIcon={ArrowUpRight}
                            asChild
                          >
                            <a href={href} aria-describedby={`delete-account-org-${id}`}>
                              {label}
                            </a>
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </>
          )}
          {!!status && !blockers.length && status.requiresReauthentication && (
            <p>{t("accountRecentLogin")}</p>
          )}
          {status?.canDelete && (
            <>
              <Banner status="error" contrast="low" size="compact">
                <BannerDescription>{t("accountWarning")}</BannerDescription>
              </Banner>
              {status.joinedOrganizationCount > 0 && (
                <p>{t("accountLeave", { count: status.joinedOrganizationCount })}</p>
              )}
              <p>{t("accountLocalFiles")}</p>
              <Field>
                <FieldLabel htmlFor="delete-account-email">{t("accountConfirmEmail")}</FieldLabel>
                <Input
                  id="delete-account-email"
                  aria-describedby="delete-account-address"
                  autoComplete="off"
                  autoCapitalize="none"
                  inputMode="email"
                  spellCheck={false}
                  disabled={busy}
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                />
              </Field>
            </>
          )}
          <Status id="delete-account-error" message={error} tone="error" />
        </div>
        <DialogFooter className="flex-wrap">
          <Button type="button" variant="tertiary" disabled={busy} onClick={onClose}>
            {t("accountCancel")}
          </Button>
          {(blockers.length > 0 || (!status && error)) && (
            <Button
              type="button"
              variant="secondary"
              leadingIcon={RefreshCw01}
              onClick={() => reload()}
            >
              {t("accountRefresh")}
            </Button>
          )}
          {!blockers.length && status?.requiresReauthentication ? (
            <BusyButton
              type="button"
              variant="primary"
              busy={busy}
              disabled={busy}
              onClick={() => void signInAgain()}
            >
              {t("accountSignInAgain")}
            </BusyButton>
          ) : (
            <BusyButton type="submit" variant="destructive" busy={busy} disabled={!ready || busy}>
              {t(busy ? "accountDeleting" : "accountConfirmDelete")}
            </BusyButton>
          )}
        </DialogFooter>
      </form>
    </Modal>
  );
}
