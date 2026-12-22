import { useNavigate, useRouter } from "@tanstack/react-router";
import { Check, Plus, RefreshCw01 } from "@untitledui/icons";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { VaultActions } from "../components/vault-actions";
import { VaultIcon } from "../components/vault-icon";
import { VaultSetup } from "../components/vault-setup";
import { AuthenticatedHeader } from "../components/authenticated-header";
import { ManagementHeader } from "../components/management-header";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FluidList,
  LoadingSkeleton,
  Modal,
  Status,
  useFluidListItem,
  type StatusValue,
} from "../components/common";
import {
  ChangeVaultPasswordDialog,
  CreateVaultDialog,
  DeleteVaultDialog,
  loadVaultCrypto,
} from "../components/vault-dialogs";
import { ApiError, getSession, request, type User } from "../lib/api";
import { signIn } from "../lib/navigation";
import { cn } from "@/lib/utils";
import { fontWeights } from "@/lib/font-weight";
import { typeClass } from "@/lib/size-context";
import {
  canManage,
  formatBytes,
  isUpgradeablePlan,
  localizedBillingUrl,
  preferredOrganization,
  rememberOrganization,
  type OrganizationPlan,
  type OrganizationSummary,
} from "../lib/organizations";
import type { PageProps } from "../lib/i18n";

export type DeletionStatus = "deleted" | "queued" | "running" | "failed";

export interface Vault {
  id: string;
  name: string;
  organizationId: string;
  createdAt: string;
  deletionStatus?: string | null;
  storageUsedBytes?: number;
  storageLimitBytes?: number;
}

function deletionMessage(status: string) {
  switch (status) {
    case "queued":
    case "running":
    case "failed":
      return "deletionRunning";
    default:
      return "deletionUnknown";
  }
}

const isDeleting = (vault: Vault) =>
  Boolean(vault.deletionStatus);

function planLabel(plan: OrganizationPlan, t: PageProps<"vaults">["t"]): string {
  switch (plan.id) {
    case "free":
      return t("planFree");
    case "starter":
      return t("planStarter");
    case "plus":
      return t("planPlus");
    case "self_hosted":
      return t("planSelfHosted");
    default:
      return plan.name;
  }
}

function QuotaSummaryBar({
  plan,
  activeVaultCount,
  totalStorageUsedBytes,
  billingUrl,
  t,
}: {
  plan: OrganizationPlan;
  activeVaultCount: number;
  totalStorageUsedBytes: number;
  billingUrl: string | null;
  t: PageProps<"vaults">["t"];
}) {
  const label = planLabel(plan, t);
  const vaultLimit = plan.limits.syncedVaults;
  const storageLimitBytes = plan.limits.storageLimitBytes;
  const vaultSummary = vaultLimit > 0
    ? t(vaultLimit === 1 ? "vaultCount" : "vaultCountPlural", {
        used: activeVaultCount,
        limit: vaultLimit,
      })
    : t(activeVaultCount === 1 ? "vaultCountUnlimited" : "vaultCountUnlimitedPlural", {
        used: activeVaultCount,
      });
  const storagePercent = storageLimitBytes > 0
    ? Math.min(100, Math.max(0, Math.round((totalStorageUsedBytes / storageLimitBytes) * 100)))
    : 0;
  const storageSummary = storageLimitBytes > 0
    ? t("storageOf", {
        used: formatBytes(totalStorageUsedBytes),
        limit: formatBytes(storageLimitBytes),
      })
    : t("storageUsed", { used: formatBytes(totalStorageUsedBytes) });
  const upgradeable = isUpgradeablePlan(plan);

  return (
    <section
      aria-label={t("quotaSummaryLabel")}
      className="mb-6 flex flex-col gap-3 rounded-xl border border-border bg-muted/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className={cn(
            typeClass("caption", "compact"),
            "inline-flex items-center rounded-md border border-border bg-background px-2 py-0.5 text-foreground",
          )}
          style={{ fontVariationSettings: fontWeights.semibold }}
        >
          {label}
        </span>
        <span
          className={cn(
            typeClass("caption", "compact"),
            "text-muted-foreground tabular-nums",
          )}
        >
          {vaultSummary}
        </span>
        <span className="hidden select-none text-border sm:inline" aria-hidden="true">
          ·
        </span>
        <div className="flex items-center gap-2.5">
          {storageLimitBytes > 0 && (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={storagePercent}
              aria-label={storageSummary}
              className="h-[3px] w-20 overflow-hidden rounded-full bg-border"
            >
              <div
                className="h-full rounded-full bg-foreground transition-[width]"
                style={{ width: `${storagePercent}%` }}
              />
            </div>
          )}
          <span
            className={cn(
              typeClass("caption", "compact"),
              "text-muted-foreground tabular-nums",
            )}
          >
            {storageSummary}
          </span>
        </div>
      </div>
      {billingUrl && (
        <div className="flex shrink-0 items-center gap-3">
          {upgradeable ? (
            <>
              <a
                href={billingUrl}
                className={cn(
                  typeClass("caption", "compact"),
                  "text-muted-foreground transition-colors hover:text-foreground",
                )}
                style={{ fontVariationSettings: fontWeights.semibold }}
              >
                {t("billing")}
              </a>
              <Button variant="primary" size="compact" asChild>
                <a href={billingUrl}>{t("upgradeToPlus")}</a>
              </Button>
            </>
          ) : (
            <Button variant="tertiary" size="compact" asChild>
              <a href={billingUrl}>{t("manageBilling")}</a>
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

function VaultRow({
  index,
  vault,
  createdLabel,
  storageLabel,
  t,
  actionsDisabled,
  onChangePassword,
  onDelete,
}: {
  index: number;
  vault: Vault;
  createdLabel: string;
  storageLabel: string | null;
  t: PageProps<"vaults">["t"];
  actionsDisabled: boolean;
  onChangePassword: () => void;
  onDelete: () => void;
}) {
  const { ref, isActive } = useFluidListItem(index);
  const iconTone = vault.deletionStatus ? "warning" : "default";
  const [copyFeedback, setCopyFeedback] = useState<
    "idle" | "id" | "cli" | "failed"
  >("idle");
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  async function copyText(text: string, kind: "id" | "cli") {
    const copied = await navigator.clipboard
      ?.writeText(text)
      .then(() => true, () => false);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    setCopyFeedback(copied ? kind : "failed");
    copyTimer.current = window.setTimeout(() => setCopyFeedback("idle"), 2000);
  }

  return (
    <article
      ref={ref}
      data-fluid-hover-index={index}
      className="relative z-10 flex items-center gap-2.5 px-3 py-1.5"
    >
      <VaultIcon size="sm" active={isActive} tone={iconTone} />
      <div className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
        <h2
          className={cn(typeClass("subtitle", "compact"), "text-foreground")}
          style={{ fontVariationSettings: fontWeights.semibold }}
        >
          {vault.name}
        </h2>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <p
            className={cn(
              typeClass("caption", "compact"),
              "text-muted-foreground tabular-nums",
            )}
          >
            {storageLabel ? `${createdLabel} · ${storageLabel}` : createdLabel}
          </p>
          {vault.deletionStatus && (
            <Badge
              variant="dot"
              size="compact"
              color="amber"
            >
              {t(deletionMessage(vault.deletionStatus))}
            </Badge>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {copyFeedback !== "idle" && (
          <span
            role="status"
            aria-live="polite"
            className={cn(
              typeClass("caption", "compact"),
              "inline-flex items-center gap-1 whitespace-nowrap",
              copyFeedback === "failed"
                ? "text-destructive"
                : "text-[color:var(--success)]",
            )}
          >
            {copyFeedback !== "failed" && (
              <Check width={13} height={13} strokeWidth={2} aria-hidden="true" />
            )}
            <span>
              {t(
                copyFeedback === "id"
                  ? "vaultIdCopied"
                  : copyFeedback === "cli"
                    ? "cliCommandCopied"
                    : "copyFailed",
              )}
            </span>
          </span>
        )}
        <VaultActions
          name={vault.name}
          t={t}
          disabled={actionsDisabled}
          onCopyId={() => void copyText(vault.id, "id")}
          onCopyCliCommand={() =>
            void copyText(`synch vault connect --vault-id ${vault.id}`, "cli")
          }
          onChangePassword={onChangePassword}
          onDelete={onDelete}
        />
      </div>
    </article>
  );
}

type VaultsProps = PageProps<"vaults"> & {
  organizationId: string | null;
};
type OpenOrganization = (id: string, replace?: boolean) => void;

export function VaultsRoute(props: VaultsProps) {
  const navigate = useNavigate();
  const openOrganization: OpenOrganization = useCallback(
    (id, replace = false) => {
      void navigate({
        to: "/o/$organizationId/vaults",
        params: { organizationId: id },
        search: { lang: props.locale },
        replace,
      });
    },
    [navigate, props.locale],
  );
  const openOrganizations = useCallback(
    (id: string) => {
      void navigate({
        to: "/organizations",
        search: { lang: props.locale, organizationId: id },
      });
    },
    [navigate, props.locale],
  );
  return (
    <VaultsPage
      key={JSON.stringify([props.organizationId, props.locale])}
      {...props}
      openOrganization={openOrganization}
      openOrganizations={openOrganizations}
    />
  );
}

export function VaultsPage({
  t,
  locale,
  organizationId,
  openOrganization,
  openOrganizations,
}: VaultsProps & {
  openOrganization: OpenOrganization;
  openOrganizations?: (id: string) => void;
}) {
  const router = useRouter({ warn: false });
  const [user, setUser] = useState<User | null>(null);
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<StatusValue>({ message: "" });
  const [creating, setCreating] = useState<OrganizationSummary | null>(null);
  const [changingPassword, setChangingPassword] = useState<Vault | null>(null);
  const [deleting, setDeleting] = useState<Vault | null>(null);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const pendingDeletions = useRef(new Map<string, string>());
  const activeRequest = useRef<AbortController | null>(null);

  const loadVaults = useCallback(
    async (viewer: User, feedback?: StatusValue, background = false) => {
      activeRequest.current?.abort();
      const controller = new AbortController();
      activeRequest.current = controller;
      const options = {
        fallback: t("unableToLoadVaults"),
        signal: controller.signal,
      };
      setLoading(true);
      if (!background) setStatus({ message: "" });
      try {
        const result = await request<{ organizations: OrganizationSummary[] }>(
          "/v1/organizations",
          options,
        );
        if (controller.signal.aborted) return;
        const visible = result.organizations.filter(canManage);

        setOrganizations(visible);
        const selected = visible.find((item) => item.id === organizationId);
        if (organizationId === null && visible.length) {
          const fallback = preferredOrganization(visible, viewer.id);
          openOrganization(fallback.id, true);
          return;
        }
        let completedMessage = "";
        if (selected) {
          rememberOrganization(viewer.id, selected.id);
          const query = new URLSearchParams({
            organizationId: selected.id,
            includeDeleting: "true",
          });
          const { vaults } = await request<{ vaults: Vault[] }>(
            `/v1/vaults?${query}`,
            options,
          );
          if (controller.signal.aborted) return;
          const visibleVaults = vaults.filter((vault) => vault.organizationId === selected.id);
          const visibleIds = new Set(visibleVaults.map((vault) => vault.id));
          completedMessage = [...pendingDeletions.current]
            .filter(([id]) => !visibleIds.has(id))
            .map(([, name]) => t("vaultDeleted", { name }))
            .join(" ");
          pendingDeletions.current = new Map(
            visibleVaults.filter(isDeleting).map((vault) => [vault.id, vault.name]),
          );
          setVaults(visibleVaults);
        } else {
          setVaults([]);
        }
        setLoaded(true);
        setRefreshRequired(false);
        setStatus(completedMessage ? { message: completedMessage, tone: "success" } : feedback ?? { message: "" });
      } catch (error) {
        if (!controller.signal.aborted) {
          if (feedback) setRefreshRequired(true);
          setStatus({
            message: feedback
              ? `${feedback.message} ${t("refreshFailed")}`
              : error instanceof ApiError
                ? error.message
                : t("apiUnavailable"),
            tone: "error",
          });
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [t, organizationId, openOrganization],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setStatus({ message: "" });
    void getSession(t("apiUnavailable"), controller.signal)
      .then(async (session) => {
        if (controller.signal.aborted) return;
        if (!session?.user) {
          signIn(locale);
          return;
        }
        setUser(session.user);
        await loadVaults(session.user);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatus({ message: t("apiUnavailable"), tone: "error" });
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
      activeRequest.current?.abort();
    };
  }, [t, locale, loadVaults, retry]);

  const dialogOpen = Boolean(creating || changingPassword || deleting || deletingAccount || connecting !== null);
  const refreshDelay = vaults.some((vault) => isDeleting(vault) && vault.deletionStatus !== "failed")
    ? 2500
    : vaults.some(isDeleting) ? 60_000 : null;
  useEffect(() => {
    if (!user || !loaded || loading || dialogOpen) return;
    const refresh = () => void loadVaults(user, undefined, true);
    // Obsidian may have created a vault while this page was in the background.
    window.addEventListener("focus", refresh);
    const timer = refreshDelay !== null ? window.setTimeout(refresh, refreshDelay) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearTimeout(timer);
    };
  }, [user, loaded, loading, dialogOpen, refreshDelay, loadVaults]);

  const organization = organizations.find((item) => item.id === organizationId);
  const firstVault =
    loaded && organization && organizations.length === 1 && vaults.length === 0;
  const showSkeleton = loading && !loaded;
  const activeVaults = vaults.filter((vault) => !isDeleting(vault));
  const activeVaultCount = activeVaults.length;
  const vaultLimit = organization?.plan?.limits.syncedVaults ?? 0;
  const atVaultLimit = Boolean(vaultLimit > 0 && activeVaultCount >= vaultLimit);
  const billingUrl = organization?.billingUrl
    ? localizedBillingUrl(organization.billingUrl, locale)
    : null;
  const totalStorageUsedBytes = activeVaults.reduce(
    (sum, vault) => sum + (vault.storageUsedBytes ?? 0),
    0,
  );

  function createdDate(vault: Vault) {
    const date = new Date(vault.createdAt);
    const formatted = Number.isNaN(date.getTime())
      ? t("unknown")
      : new Intl.DateTimeFormat(locale, {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).format(date);
    return t("created", { date: formatted });
  }

  function vaultStorageLabel(vault: Vault): string | null {
    if (vault.storageUsedBytes === undefined && !organization?.plan) return null;
    const used = vault.storageUsedBytes ?? 0;
    const limit =
      vault.storageLimitBytes && vault.storageLimitBytes > 0
        ? vault.storageLimitBytes
        : (organization?.plan?.limits.storageLimitBytes ?? 0);
    return limit > 0 ? `${formatBytes(used)} / ${formatBytes(limit)}` : formatBytes(used);
  }

  return (
    <>
      <AuthenticatedHeader
        activeRoute="vaults"
        locale={locale}
        t={t}
        user={user}
        disabled={!loaded && (loading || (organizationId === null && organizations.length > 0))}
        organizations={organizations}
        selectedOrganizationId={organizationId}
        activeOrganization={organization ?? null}
        onSelectOrganization={openOrganization}
        showOrganizationLink={!loaded || organizations.length > 0}
        onDeletionOpenChange={setDeletingAccount}
        settings={
          organization && {
            label: t("organizations"),
            open: () => {
              if (openOrganizations) {
                openOrganizations(organization.id);
              } else if (router) {
                void router.navigate({
                  to: "/organizations",
                  search: { lang: locale, organizationId: organization.id },
                });
              }
            },
          }
        }
      />
      <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 sm:px-6 max-w-3xl pt-3 pb-8 sm:pt-5 sm:pb-12">
        <ManagementHeader
          title={t(firstVault ? "setupTitle" : "title")}
          actions={
            organization &&
            loaded && (
              <Button
                leadingIcon={Plus}
                type="button"
                variant={atVaultLimit ? "secondary" : "primary"}
                disabled={loading || refreshRequired || atVaultLimit}
                title={
                  atVaultLimit && organization.plan
                    ? t("vaultLimitReached", { plan: planLabel(organization.plan, t) })
                    : undefined
                }
                onClick={() => {
                  if (atVaultLimit) return;
                  setCreating(organization);
                  void loadVaultCrypto().catch(() => {});
                }}
              >
                {t("createVault")}
              </Button>
            )
          }
        >
          {status.message && (
            <div
              className={cn(
                "flex flex-wrap items-center gap-2.5",
                firstVault && "justify-center",
              )}
            >
              <Status {...status} />
              {status.tone === "error" && !loading && (
                <Button
                  type="button"
                  variant="tertiary"
                  size="compact"
                  leadingIcon={RefreshCw01}
                  onClick={() =>
                    user
                      ? void loadVaults(user)
                      : setRetry((value) => value + 1)
                  }
                >
                  {t("retry")}
                </Button>
              )}
            </div>
          )}
        </ManagementHeader>

        {firstVault && <VaultSetup t={t} email={user?.email ?? ""} />}

        {!firstVault && organization && loaded && organization.plan && (
          <QuotaSummaryBar
            plan={organization.plan}
            activeVaultCount={activeVaultCount}
            totalStorageUsedBytes={totalStorageUsedBytes}
            billingUrl={billingUrl}
            t={t}
          />
        )}

        {!firstVault && (
          <section
            id="vault-list"
            className="grid min-w-0 gap-6 sm:gap-8"
            aria-busy={loading}
          >
            {showSkeleton && <LoadingSkeleton />}
            {organization &&
              loaded &&
              (vaults.length > 0 ? (
                <div className="-mx-3">
                  <FluidList>
                    {vaults.map((vault, index) => (
                      <VaultRow
                        key={vault.id}
                        index={index}
                        vault={vault}
                        createdLabel={createdDate(vault)}
                        storageLabel={vaultStorageLabel(vault)}
                        t={t}
                        actionsDisabled={
                          loading || refreshRequired || isDeleting(vault)
                        }
                        onChangePassword={() => {
                          setChangingPassword(vault);
                          void loadVaultCrypto().catch(() => {});
                        }}
                        onDelete={() => setDeleting(vault)}
                      />
                    ))}
                  </FluidList>
                </div>
              ) : (
                <p className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
                  {t("emptyOrganization")}
                </p>
              ))}
          </section>
        )}

        {loaded && !organization && (organizationId !== null || !organizations.length) && (
          <section className="grid justify-items-center gap-2 p-5 text-center">
            <div className="grid max-w-md gap-1.5">
              <h2
                className={cn(typeClass("title", "compact"), "text-foreground")}
                style={{ fontVariationSettings: fontWeights.semibold }}
              >
                {t(organizationId === null ? "noManagedOrganization" : "organizationUnavailable")}
              </h2>
              <p className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
                {t(organizations.length ? "chooseOrganizationHelp" : "noManagedOrganizationHelp")}
              </p>
            </div>
          </section>
        )}
      </main>

      {creating && user && (
        <CreateVaultDialog
          t={t}
          organizationId={creating.id}
          onClose={() => setCreating(null)}
          onSuccess={(name) => {
            setCreating(null);
            setConnecting(name);
            void loadVaults(user, { message: t("createdVault", { name }), tone: "success" });
          }}
        />
      )}

      {connecting !== null && (
        <Modal
          id="connect-guide"
          busy={false}
          title={t("setupConnectTitle", { name: connecting })}
          onClose={() => setConnecting(null)}
        >
          <div className="mb-4 grid min-w-0 gap-3">
            <div className="grid gap-1.5 pr-7">
              <DialogTitle>
                {t("setupConnectTitle", { name: connecting })}
              </DialogTitle>
              <p className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
                {t("setupConnectIntro")}
              </p>
            </div>
            <VaultSetup
              t={t}
              email={user?.email ?? ""}
              vaultName={connecting}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setConnecting(null)}
            >
              {t("setupClose")}
            </Button>
          </DialogFooter>
        </Modal>
      )}

      {changingPassword && user && (
        <ChangeVaultPasswordDialog
          t={t}
          vault={changingPassword}
          userId={user.id}
          onClose={() => setChangingPassword(null)}
          onSuccess={(name) => {
            setChangingPassword(null);
            setStatus({
              message: t("passwordChanged", { name }),
              tone: "success",
            });
          }}
        />
      )}

      {deleting && user && (
        <DeleteVaultDialog
          t={t}
          vault={deleting}
          onClose={() => setDeleting(null)}
          onSuccess={(name, result) => {
            if (result !== "deleted") pendingDeletions.current.set(deleting.id, name);
            setDeleting(null);
            const message = result === "deleted" ? "vaultDeleted" : "vaultDeletionInProgress";
            void loadVaults(user, { message: t(message, { name }), tone: result === "deleted" ? "success" : undefined });
          }}
        />
      )}
    </>
  );
}
