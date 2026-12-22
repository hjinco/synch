import { ArrowUpRight, Check, LogOut01 } from "@untitledui/icons";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AppLink } from "@/components/app-link";
import { useEffect, useState } from "react";
import {
  BusyButton,
  LoadingSkeleton,
  Status,
  type StatusValue,
} from "../components/common";
import { AuthenticatedHeader } from "../components/authenticated-header";
import { ManagementHeader } from "../components/management-header";
import { VaultIcon } from "../components/vault-icon";
import {
  ApiError,
  errorMessage,
  getSession,
  request,
  signOut,
  type User,
} from "../lib/api";
import { localUrl, signIn } from "../lib/navigation";
import { cn } from "@/lib/utils";
import { fontWeights } from "@/lib/font-weight";
import { useShape } from "@/lib/shape-context";
import { surfaceClasses } from "@/lib/surface-classes";
import { typeClass } from "@/lib/size-context";
import {
  canManage,
  type InvitationStatus,
  type Role,
} from "../lib/organizations";
import type { PageProps } from "../lib/i18n";

interface InvitationDetail {
  organizationId: string;
  organizationName: string;
  role: Role;
  status: InvitationStatus;
  vaults: { vaultId: string; name: string }[];
}

function statusBadgeColor(status: InvitationStatus) {
  switch (status) {
    case "accepted":
      return "green" as const;
    case "pending":
      return "amber" as const;
    case "rejected":
      return "red" as const;
    default:
      return "gray" as const;
  }
}

export function InvitationsPage({ t, locale }: PageProps<"invitations">) {
  const shape = useShape();
  const [id] = useState(
    () => new URLSearchParams(location.search).get("invitationId")?.trim() || null,
  );
  const vaultsUrl = localUrl("/vaults", locale);
  const [user, setUser] = useState<User | null>(null);
  const [invitation, setInvitation] = useState<InvitationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusValue>({ message: "" });

  useEffect(() => {
    const controller = new AbortController();
    async function initialize() {
      try {
        const session = await getSession(t("failed"), controller.signal);
        if (controller.signal.aborted) return;
        setUser(session?.user ?? null);
        if (!id) throw new Error(t("missing"));
        const detail = await request<InvitationDetail>(
          `/v1/invitations/${encodeURIComponent(id)}`,
          { fallback: t("failed"), signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setInvitation(detail);
          setStatus({
            message: t(detail.status),
            tone: detail.status === "accepted" ? "success" : undefined,
          });
        }
      } catch (error) {
        if (!controller.signal.aborted)
          setStatus({
            message:
              error instanceof ApiError && error.status === 403
                ? t("wrongAccount")
                : errorMessage(error, t("failed")),
            tone: "error",
          });
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void initialize();
    return () => controller.abort();
  }, [id, t]);

  async function decide(action: "accept" | "reject") {
    if (busy || !id || !invitation) return;
    setBusy(true);
    try {
      const result = await request<{ organizationId: string }>(
        `/v1/invitations/${encodeURIComponent(id)}/${action}`,
        { method: "POST", fallback: t("failed") },
      );
      setInvitation({
        ...invitation,
        organizationId: result.organizationId ?? invitation.organizationId,
        status: action === "accept" ? "accepted" : "rejected",
      });
      setStatus({
        message: t(action === "accept" ? "next" : "rejected"),
        tone: action === "accept" ? "success" : undefined,
      });
    } catch (error) {
      setStatus({ message: errorMessage(error, t("failed")), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function switchAccount() {
    if (busy) return;
    setBusy(true);
    try {
      await signOut(t("failed"));
      setInvitation(null);
      setUser(null);
      signIn(locale);
    } catch (error) {
      setStatus({ message: errorMessage(error, t("failed")), tone: "error" });
      setBusy(false);
    }
  }

  return (
    <>
      <AuthenticatedHeader
        activeRoute="invitations"
        locale={locale}
        t={t}
        user={user}
        disabled={busy}
        rightSlot={
          user ? (
            <div className="flex min-w-0 items-center gap-3">
              {user.email && (
                <span
                  id="user"
                  className={cn(
                    typeClass("caption", "compact"),
                    "hidden truncate text-muted-foreground sm:inline",
                  )}
                >
                  {user.email}
                </span>
              )}
              <Button
                type="button"
                variant="tertiary"
                size="compact"
                leadingIcon={LogOut01}
                disabled={busy}
                onClick={() => void switchAccount()}
              >
                {t("switchAccount")}
              </Button>
            </div>
          ) : undefined
        }
      />
      <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 sm:px-6 max-w-3xl pt-3 pb-8 sm:pt-5 sm:pb-12">
        <ManagementHeader title={t("title")} />

      <div className="grid max-w-2xl gap-3">
        {loading ? (
          <LoadingSkeleton rows={2} />
        ) : (
          <Status {...status} />
        )}

        {!loading && !invitation && (
          <div className="flex items-center pt-1">
            <Button variant="tertiary" asChild>
              <AppLink href={vaultsUrl}>{t("goToVaults")}</AppLink>
            </Button>
          </div>
        )}

        {invitation && (
          <section id="detail" className="grid gap-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2
                className={cn(
                  typeClass("title", "compact"),
                  "min-w-0 wrap-anywhere text-foreground",
                )}
                style={{ fontVariationSettings: fontWeights.semibold }}
              >
                {invitation.organizationName}
              </h2>
              <Badge
                variant="dot"
                color={statusBadgeColor(invitation.status)}
              >
                {t(invitation.status)}
              </Badge>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
                {t("organizationRole")}
              </span>
              <Badge color="accent" size="compact">
                {t(invitation.role)}
              </Badge>
            </div>

            {invitation.vaults.length > 0 && (
              <ul className="grid gap-2">
                {invitation.vaults.map((vault) => (
                  <li
                    key={vault.vaultId}
                    className={cn(
                      surfaceClasses(2, 2),
                      shape.item,
                      "flex items-center gap-3 px-3.5 py-2.5",
                    )}
                  >
                    <VaultIcon size="sm" />
                    <span
                      className={cn(
                        typeClass("body", "compact"),
                        "min-w-0 wrap-anywhere text-foreground",
                      )}
                      style={{ fontVariationSettings: fontWeights.semibold }}
                    >
                      {vault.name}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {invitation.status === "pending" && (
              <div className="flex flex-wrap items-center gap-2.5 border-t border-border/60 pt-4">
                <BusyButton
                  busy={busy}
                  type="button"
                  variant="primary"
                  leadingIcon={Check}
                  disabled={busy}
                  onClick={() => void decide("accept")}
                >
                  {t("accept")}
                </BusyButton>
                <BusyButton
                  busy={busy}
                  type="button"
                  variant="tertiary"
                  disabled={busy}
                  onClick={() => void decide("reject")}
                >
                  {t("reject")}
                </BusyButton>
              </div>
            )}

            {invitation.status === "accepted" && (
              <div className="flex items-center border-t border-border/60 pt-4">
                <Button
                  variant="primary"
                  trailingIcon={ArrowUpRight}
                  asChild
                >
                  <AppLink
                    href={
                      canManage({ role: invitation.role })
                        ? localUrl("/organizations", locale, {
                            organizationId: invitation.organizationId,
                          })
                        : vaultsUrl
                    }
                  >
                    {canManage({ role: invitation.role })
                      ? t("organizations")
                      : t("openVaults")}
                  </AppLink>
                </Button>
              </div>
            )}
          </section>
        )}
      </div>
    </main>
    </>
  );
}
