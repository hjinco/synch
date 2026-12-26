import { useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy01,
  CreditCard01,
  RefreshCw01,
  UserPlus01,
} from "@untitledui/icons";
import {
  Banner,
  BannerTitle,
  BannerDescription,
  BannerActions,
} from "@/components/ui/banner";
import { AppLink } from "@/components/app-link";
import { Button } from "@/components/ui/button";
import { FieldLabel, Field } from "@/components/ui/field";
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { AccountMenu } from "../components/account-menu";
import { ManagementHeader } from "../components/management-header";
import { VaultIcon } from "../components/vault-icon";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SubmitEvent,
} from "react";
import {
  BusyButton,
  FluidList,
  LoadingSkeleton,
  Spinner,
  Status,
  useFluidListItem,
  type StatusValue,
} from "../components/common";
import { errorMessage, getSession, request, type User } from "../lib/api";
import { localUrl, signIn } from "../lib/navigation";
import { cn } from "@/lib/utils";
import { fontWeights } from "@/lib/font-weight";
import { useShape } from "@/lib/shape-context";
import { surfaceClasses } from "@/lib/surface-classes";
import { Elevated } from "@/lib/elevated";
import { typeClass } from "@/lib/size-context";
import {
  canManage,
  organizationPath,
  organizationVaultsPath,
  rememberOrganization,
  preferredOrganization,
  isSelfHosted,
  organizationBillingUrl,
  type Invitation,
  type Member,
  type Organization,
  type OrganizationSummary,
  type Role,
} from "../lib/organizations";
import type { PageProps, Translator } from "../lib/i18n";

type Action = () => Promise<unknown>;
interface ManagementProps {
  organization: Organization;
  busy: boolean;
  pendingAction: string;
  feedbackFor: (key: string) => ReactNode;
  t: Translator<"organizations">;
  perform: (action: Action, key: string) => Promise<void>;
  api: <T = unknown>(
    suffix: string,
    method: string,
    body?: unknown,
  ) => Promise<T>;
}

export function OrganizationsPage({
  t,
  locale,
}: PageProps<"organizations">) {
  const router = useRouter({ warn: false });
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [organization, setOrganization] = useState<Organization | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [busy, setBusy] = useState(true);
  const lock = useRef(false);
  const pageSignal = useRef<AbortSignal | null>(null);
  const [pendingAction, setPendingAction] = useState("");
  const [statusAction, setStatusAction] = useState("");
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [retry, setRetry] = useState(0);
  const [status, setStatus] = useState<StatusValue>({ message: "" });

  function applyOrganization(detail: Organization, viewer: User) {
    if (!canManage(detail)) {
      setOrganization(null);
      location.replace(localUrl("/vaults", locale));
      return;
    }
    rememberOrganization(viewer.id, detail.id);
    setOrganization(detail);
    setOrganizations((items) =>
      items.map((item) =>
        item.id === detail.id ? { ...item, name: detail.name } : item,
      ),
    );
    const url = new URL(location.href);
    if (url.searchParams.get("organizationId") !== detail.id) {
      url.searchParams.set("organizationId", detail.id);
      history.replaceState(history.state, "", url);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    pageSignal.current = controller.signal;
    // A slow destination can leave settings mounted after its URL has changed.
    const pathname = router?.history.location.pathname;
    const unsubscribe = router?.history.subscribe(({ location: next }) => {
      if (next.pathname !== pathname) controller.abort();
      else if (controller.signal.aborted) setRetry((value) => value + 1);
    });
    lock.current = false;
    setPendingAction("");
    setBusy(true);
    setStatus({ message: "" });
    async function initialize() {
      try {
        const session = await getSession(t("failed"), controller.signal);
        if (controller.signal.aborted) return;
        if (!session?.user) {
          signIn(locale);
          return;
        }
        setUser(session.user);
        const result = await request<{ organizations: OrganizationSummary[] }>(
          "/v1/organizations",
          { fallback: t("failed"), signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const visible = result.organizations.filter(canManage);
        if (!visible.length) {
          location.replace(localUrl("/vaults", locale));
          return;
        }
        setOrganizations(visible);
        const requested = new URLSearchParams(location.search).get(
          "organizationId",
        );
        const id = preferredOrganization(visible, session.user.id, requested).id;
        setSelectedId(id);
        const detail = await request<Organization>(organizationPath(id), {
          fallback: t("failed"),
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          applyOrganization(detail, session.user);
          setStatus({ message: "" });
        }
      } catch (error) {
        if (!controller.signal.aborted)
          setStatus({
            message: errorMessage(error, t("failed")),
            tone: "error",
          });
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    void initialize();
    return () => {
      unsubscribe?.();
      controller.abort();
    };
  }, [t, locale, retry, router]);

  async function perform(action: Action, key: string, id = selectedId) {
    const signal = pageSignal.current;
    if (!user || !signal || signal.aborted || lock.current || busy) return;
    lock.current = true;
    setBusy(true);
    setPendingAction(key);
    if (key !== "refresh") setStatusAction(key);
    const isRead = key === "switch" || key === "refresh";
    let committed = false;
    setStatus({ message: isRead ? "" : t("working") });
    try {
      const message = await action();
      if (signal.aborted) return;
      if (key === "leave") {
        setOrganization(null);
        location.assign(localUrl("/organizations", locale));
        return;
      }
      committed = !isRead;
      const detail = await request<Organization>(organizationPath(id), {
        fallback: t("failed"),
        signal,
      });
      if (signal.aborted) return;
      applyOrganization(detail, user);
      setRefreshRequired(false);
      setStatus({
        message: isRead
          ? ""
          : typeof message === "string"
            ? message
            : t("saved"),
        tone: "success",
      });
    } catch (error) {
      if (signal.aborted) return;
      if (key === "switch") setSelectedId(organization?.id ?? "");
      setRefreshRequired(committed || (isRead && refreshRequired));
      setStatus({
        message: committed
          ? t("savedRefreshFailed")
          : errorMessage(error, t("failed")),
        tone: "error",
      });
    } finally {
      if (!signal.aborted) {
        setPendingAction("");
        lock.current = false;
        setBusy(false);
      }
    }
  }

  function api<T = unknown>(suffix: string, method: string, body?: unknown) {
    return request<T>(organizationPath(selectedId, suffix), {
      method,
      body,
      fallback: t("failed"),
      signal: pageSignal.current ?? undefined,
    });
  }

  const mutationBlocked = busy || refreshRequired;

  function feedbackFor(key: string) {
    if (statusAction !== key && !statusAction.startsWith(`${key}:`))
      return null;
    if (!status.message && !refreshRequired) return null;
    return (
      <div className="grid min-w-0 justify-items-start gap-3 wrap-anywhere">
        <Status {...status} id="action-status" />
        {refreshRequired && (
          <BusyButton
            type="button"
            variant="secondary"
            size="compact"
            leadingIcon={RefreshCw01}
            busy={pendingAction === "refresh"}
            disabled={busy}
            onClick={() => void perform(async () => {}, "refresh")}
          >
            {t("refresh")}
          </BusyButton>
        )}
      </div>
    );
  }

  const props: ManagementProps | null = organization
    ? {
        organization,
        busy: mutationBlocked,
        pendingAction,
        feedbackFor,
        t,
        perform,
        api,
      }
    : null;

  const billingUrl = organizationBillingUrl(organization, locale);

  const showDetail = organization && pendingAction !== "switch";

  return (
    <>
      <header className="flex min-h-11 w-full items-start gap-2 px-4 py-2">
        <Button
          variant="tertiary"
          size="compact"
          leadingIcon={ArrowLeft}
          asChild
        >
          <AppLink
            id="vaults-link"
            href={localUrl(organization ? organizationVaultsPath(organization.id) : "/vaults", locale)}
          >
            {t("vaults")}
          </AppLink>
        </Button>
        {user && (
          <AccountMenu
            user={user}
            t={t}
            locale={locale}
            disabled={busy}
            organizations={organizations}
            selectedId={selectedId}
            onSelect={(id) => {
              setSelectedId(id);
              void perform(async () => {}, "switch", id);
            }}
          />
        )}
      </header>
      <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 sm:px-6 max-w-3xl pt-3 pb-8 sm:pt-5 sm:pb-12">
        <ManagementHeader
          id="organization-header"
          title={
            (pendingAction === "switch"
              ? organizations.find((item) => item.id === selectedId)?.name
              : organization?.name) ?? t("title")
          }
          actions={
            showDetail ? (
              <>
                <Badge variant="dot" color="accent">
                  {t(organization.role)}
                </Badge>
                {organization.sharing.enabled && billingUrl && (
                  <Button
                    variant="tertiary"
                    size="compact"
                    leadingIcon={CreditCard01}
                    trailingIcon={ArrowUpRight}
                    asChild
                  >
                    <a href={billingUrl}>{t("billing")}</a>
                  </Button>
                )}
              </>
            ) : undefined
          }
        />

        {["", "switch", "leave"].includes(statusAction) && (
          <div className="mb-5">{feedbackFor(statusAction)}</div>
        )}

        {!organization && !busy && (
          <div>
            <BusyButton
              type="button"
              variant="secondary"
              leadingIcon={RefreshCw01}
              onClick={() => setRetry((value) => value + 1)}
            >
              {t("refresh")}
            </BusyButton>
          </div>
        )}

        <div id="detail" className="grid min-w-0 gap-6 sm:gap-8" aria-busy={busy}>
          {busy && (!organization || pendingAction === "switch") && (
            <LoadingSkeleton />
          )}
          {showDetail && props && (
            <>
              {!organization.sharing.enabled && !isSelfHosted(organization) && (
                <SharingNotice
                  organization={organization}
                  billingUrl={billingUrl}
                  t={t}
                />
              )}

              <section className="grid gap-3">
                <form
                  className="grid min-w-0 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
                  key={`${organization.id}:${organization.name}`}
                  onSubmit={(event) => {
                    event.preventDefault();
                    const name = new FormData(event.currentTarget).get("name");
                    void perform(() => api("", "PATCH", { name }), "rename");
                  }}
                >
                  <Field>
                    <FieldLabel htmlFor="org-name">{t("name")}</FieldLabel>
                    <Input
                      id="org-name"
                      name="name"
                      defaultValue={organization.name}
                      maxLength={100}
                      required
                      disabled={mutationBlocked}
                    />
                  </Field>
                  <BusyButton
                    busy={pendingAction === "rename"}
                    type="submit"
                    variant="secondary"
                    disabled={mutationBlocked}
                    className="justify-self-start sm:justify-self-end"
                  >
                    {t("rename")}
                  </BusyButton>
                </form>
                {feedbackFor("rename")}
              </section>

              <Members {...props} />

              {(organization.sharing.enabled ||
                organization.invitations.some(
                  (invitation) => invitation.status === "pending",
                )) && <Invitations key={organization.id} {...props} />}

              <section className="grid gap-3">
                <div className="flex items-center justify-between gap-3">
                  <h2
                    className={cn(typeClass("title", "compact"), "text-foreground")}
                    style={{ fontVariationSettings: fontWeights.semibold }}
                  >
                    {t("vaults")}
                  </h2>
                  {organization.vaults.length > 0 && (
                    <Badge
                      variant="solid"
                      color="gray"
                      size="compact"
                    >
                      {organization.vaults.length}
                    </Badge>
                  )}
                </div>

                {organization.vaults.some(
                  (vault) =>
                    vault.status === "pending_key" ||
                    vault.members.some(
                      (member) => member.status === "pending_key",
                    ),
                ) && (
                  <Banner status="warning" contrast="low" size="compact">
                    <BannerDescription>{t("keyHelp")}</BannerDescription>
                  </Banner>
                )}

                {organization.vaults.length > 0 ? (
                  <div className="grid gap-3">
                    {organization.vaults.map((vault) => (
                      <OrganizationVaultCard
                        key={vault.id}
                        vault={vault}
                        sharingEnabled={organization.sharing.enabled}
                        t={t}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="grid justify-items-center gap-2 py-4 text-center">
                    <p
                      className={cn(
                        typeClass("body", "compact"),
                        "text-muted-foreground",
                      )}
                    >
                      {t("noVaults")}
                    </p>
                    <Button variant="secondary" size="compact" asChild>
                      <AppLink
                        href={localUrl(
                          organizationVaultsPath(organization.id),
                          locale,
                        )}
                      >
                        {t("vaults")}
                      </AppLink>
                    </Button>
                  </div>
                )}
              </section>

              {organization.role !== "owner" && user && (
                <div className="flex justify-end">
                  <ActionButton
                    danger
                    pending={pendingAction === "leave"}
                    busy={mutationBlocked}
                    onClick={() => {
                      if (!confirm(t("removeConfirm"))) return;
                      void perform(
                        () => api(`/members/${encodeURIComponent(user.id)}`, "DELETE"),
                        "leave",
                      );
                    }}
                  >
                    {t("leave")}
                  </ActionButton>
                </div>
              )}
            </>
          )}
        </div>
      </main>
    </>
  );
}

function OrganizationVaultCard({
  vault,
  sharingEnabled,
  t,
}: {
  vault: Organization["vaults"][number];
  sharingEnabled: boolean;
  t: Translator<"organizations">;
}) {
  const shape = useShape();
  return (
    <Elevated
      offset={1}
      shadowLevel={2}
      className={cn(shape.item, "grid gap-2 p-3")}
    >
      <div className="flex flex-wrap items-center gap-3">
        <VaultIcon size="sm" />
        <h3
          className={cn(
            typeClass("subtitle", "compact"),
            "min-w-0 flex-1 wrap-anywhere text-foreground",
          )}
          style={{ fontVariationSettings: fontWeights.semibold }}
        >
          {vault.name}
        </h3>
        {vault.shared && !sharingEnabled && (
          <Badge variant="dot" size="compact" color="amber">
            {t("syncPaused")}
          </Badge>
        )}
      </div>
      {vault.members.length > 0 && (
        <div className="grid gap-3 pt-1">
          {vault.members.map((member) => (
            <div
              key={member.userId ?? member.email}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span
                className={cn(
                  typeClass("caption", "compact"),
                  "min-w-0 wrap-anywhere text-muted-foreground",
                )}
              >
                {member.email}
              </span>
              <Badge
                variant="dot"
                size="compact"
                color={
                  member.status === "active"
                    ? "green"
                    : member.status === "revoked"
                      ? "red"
                      : "amber"
                }
              >
                {t(member.status)}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </Elevated>
  );
}

function SharingNotice({
  organization,
  billingUrl,
  t,
}: {
  organization: Organization;
  billingUrl?: string | null;
  t: Translator<"organizations">;
}) {
  const paused = organization.vaults.some((vault) => vault.shared);
  return (
    <Banner
      status={paused ? "warning" : "info"}
      contrast="high"
      aria-labelledby="sharing-notice-title"
    >
      <BannerTitle id="sharing-notice-title">
        {t(paused ? "sharingPausedTitle" : "sharingUpgradeTitle")}
      </BannerTitle>
      <BannerDescription>
        {t(paused ? "sharingPausedBody" : "sharingUpgradeBody")}
        {!billingUrl && <> {t("sharingContactOwner")}</>}
      </BannerDescription>
      {billingUrl && (
        <BannerActions>
          <Button
            variant="secondary"
            size="compact"
            trailingIcon={ArrowUpRight}
            asChild
          >
            <a href={billingUrl}>
              {t(paused ? "restoreSharing" : "startPlus")}
            </a>
          </Button>
        </BannerActions>
      )}
    </Banner>
  );
}

function ActionButton({
  children,
  danger,
  pending = false,
  busy,
  "aria-label": ariaLabel,
  onClick,
}: {
  children: ReactNode;
  danger?: boolean;
  pending?: boolean;
  busy: boolean;
  "aria-label"?: string;
  onClick: () => void;
}) {
  return (
    <BusyButton
      busy={pending}
      type="button"
      disabled={busy}
      variant={danger ? "destructive" : "secondary"}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children}
    </BusyButton>
  );
}

function MemberRow({
  index,
  member,
  organizationRole,
  busy,
  pendingAction,
  t,
  perform,
  api,
}: {
  index: number;
  member: Member;
  organizationRole: Role;
  busy: boolean;
  pendingAction: string;
  t: Translator<"organizations">;
  perform: ManagementProps["perform"];
  api: ManagementProps["api"];
}) {
  const { ref } = useFluidListItem(index);
  const label = member.name || member.email;
  const initial = Array.from(label.trim())[0]?.toLocaleUpperCase() || "?";

  return (
    <div ref={ref} data-fluid-hover-index={index} className="relative z-10 flex flex-wrap items-center gap-2.5 px-3 py-1.5">
      <div className="flex min-w-0 flex-[1_1_12rem] flex-wrap items-center gap-3 wrap-anywhere">
        <span
          className={cn(
            surfaceClasses(2, 2),
            typeClass("caption", "compact"),
            "grid size-7 shrink-0 place-items-center rounded-full text-foreground",
          )}
          style={{ fontVariationSettings: fontWeights.semibold }}
          aria-hidden="true"
        >
          {initial}
        </span>
        <div className="grid min-w-0 gap-0.5">
          <span
            className={cn(typeClass("subtitle", "compact"), "text-foreground")}
            style={{ fontVariationSettings: fontWeights.semibold }}
          >
            {member.name}
          </span>
          <span className={cn(typeClass("caption", "compact"), "text-muted-foreground")}>
            {member.email}
          </span>
        </div>
      </div>
      <div
        className="ms-auto flex flex-wrap items-center gap-2"
        aria-busy={pendingAction === `role:${member.id}`}
      >
        {pendingAction === `role:${member.id}` && <Spinner />}
        {member.role === "owner" || organizationRole !== "owner" ? (
          <Badge
            variant="dot"
            color={member.role === "owner" ? "accent" : "gray"}
          >
            {t(member.role)}
          </Badge>
        ) : (
          <Select
            disabled={busy}
            value={member.role}
            onValueChange={(role) => {
              void perform(
                () =>
                  api(`/members/${encodeURIComponent(member.id)}`, "PATCH", {
                    role,
                  }),
                `role:${member.id}`,
              );
            }}
          >
            <SelectTrigger aria-label={t("roleFor", { name: label })} />
            <SelectContent>
              {(["member", "admin"] as const).map((role, idx) => (
                <SelectItem index={idx} key={role} value={role}>
                  {t(role)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {member.role !== "owner" &&
          (organizationRole === "owner" || member.role === "member") && (
            <ActionButton
              busy={busy}
              pending={pendingAction === `remove:${member.id}`}
              danger
              aria-label={t("removeMember", { name: label })}
              onClick={() => {
                if (!confirm(t("removeConfirm"))) return;
                void perform(async () => {
                  const result = await api<{ pending?: boolean }>(
                    `/members/${encodeURIComponent(member.id)}`,
                    "DELETE",
                  );
                  return t(result.pending ? "pendingRefresh" : "saved");
                }, `remove:${member.id}`);
              }}
            >
              {t("remove")}
            </ActionButton>
          )}
      </div>
    </div>
  );
}

function EmptyList({ children }: { children: string }) {
  return <p className={cn(typeClass("body", "compact"), "py-4 text-center text-muted-foreground")}>{children}</p>;
}

function Members({
  organization,
  busy,
  pendingAction,
  feedbackFor,
  t,
  perform,
  api,
}: ManagementProps) {
  return (
    <section className="grid gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2
          className={cn(typeClass("title", "compact"), "text-foreground")}
          style={{ fontVariationSettings: fontWeights.semibold }}
        >
          {t("members")}
        </h2>
        <Badge
          variant="solid"
          color="gray"
          size="compact"
        >
          {organization.members.length}
        </Badge>
      </div>
      {organization.members.length > 0 ? (
        <FluidList className="-mx-3">
          {organization.members.map((member, index) => (
            <MemberRow
              key={member.id}
              index={index}
              member={member}
              organizationRole={organization.role}
              busy={busy}
              pendingAction={pendingAction}
              t={t}
              perform={perform}
              api={api}
            />
          ))}
        </FluidList>
      ) : (
        <EmptyList>{t("noMembers")}</EmptyList>
      )}

      {feedbackFor("role")}
      {feedbackFor("remove")}
    </section>
  );
}

function InvitationRow({
  index,
  invitation,
  sharingEnabled,
  busy,
  pendingAction,
  t,
  perform,
  send,
  api,
}: {
  index: number;
  invitation: Invitation;
  sharingEnabled: boolean;
  busy: boolean;
  pendingAction: string;
  t: Translator<"organizations">;
  perform: ManagementProps["perform"];
  send: (suffix: string, body?: unknown) => Promise<string>;
  api: ManagementProps["api"];
}) {
  const { ref } = useFluidListItem(index);
  const expired = new Date(invitation.expiresAt).getTime() <= Date.now();

  return (
    <div ref={ref} data-fluid-hover-index={index} className="relative z-10 flex flex-wrap items-center gap-2.5 px-3 py-1.5">
      <span className="flex min-w-0 flex-[1_1_12rem] flex-wrap items-center gap-3 wrap-anywhere">
        <span className={cn(typeClass("body", "compact"), "text-foreground")}>
          {invitation.email}
        </span>
        <Badge
          variant="dot"
          size="compact"
          color={expired ? "gray" : "amber"}
        >
          {t(expired ? "expired" : "pending")}
        </Badge>
      </span>
      <div className="ms-auto flex flex-wrap items-center gap-2">
        {!expired && sharingEnabled && (
          <ActionButton
            pending={pendingAction === `resend:${invitation.id}`}
            busy={busy}
            aria-label={t("resendInvitation", { email: invitation.email })}
            onClick={() =>
              void perform(
                () =>
                  send(
                    `/invitations/${encodeURIComponent(invitation.id)}/resend`,
                  ),
                `resend:${invitation.id}`,
              )
            }
          >
            {t("resend")}
          </ActionButton>
        )}
        <BusyButton
          busy={pendingAction === `cancel:${invitation.id}`}
          type="button"
          variant="ghost"
          disabled={busy}
          aria-label={t("cancelInvitation", { email: invitation.email })}
          onClick={() =>
            void perform(
              () =>
                api(
                  `/invitations/${encodeURIComponent(invitation.id)}/cancel`,
                  "POST",
                ),
              `cancel:${invitation.id}`,
            )
          }
        >
          {t("cancel")}
        </BusyButton>
      </div>
    </div>
  );
}

function Invitations({
  organization,
  busy,
  pendingAction,
  feedbackFor,
  t,
  perform,
  api,
}: ManagementProps) {
  const [inviteUrl, setInviteUrl] = useState("");
  const shape = useShape();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "manual">("idle");
  const inviteLinkInput = useRef<HTMLInputElement>(null);
  const copyTimer = useRef<number | null>(null);
  const pending = organization.invitations.filter(
    (invitation) => invitation.status === "pending",
  );

  useEffect(() => {
    setCopyStatus("idle");
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, [inviteUrl]);

  async function send(suffix: string, body?: unknown) {
    const result = await api<{ url: string; emailSent: boolean }>(
      suffix,
      "POST",
      body,
    );
    setInviteUrl(result.url);
    setEmail("");
    return t(result.emailSent ? "sent" : "linkReady");
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void perform(() => send("/invitations", { email, role }), "invite");
  }

  async function copyInviteUrl() {
    const input = inviteLinkInput.current;
    if (!input || !inviteUrl) return;
    const copied = await navigator.clipboard?.writeText(inviteUrl).then(() => true, () => false);
    if (inviteLinkInput.current !== input || input.value !== inviteUrl) return;
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    if (!copied) {
      setCopyStatus("manual");
      input.focus();
      input.select();
      return;
    }
    setCopyStatus("copied");
    copyTimer.current = window.setTimeout(() => setCopyStatus("idle"), 1800);
  }

  return (
    <section className="org-invitations grid gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2
          className={cn(typeClass("title", "compact"), "text-foreground")}
          style={{ fontVariationSettings: fontWeights.semibold }}
        >
          {t("invitations")}
        </h2>
        {pending.length > 0 && (
          <Badge
            variant="solid"
            color="gray"
            size="compact"
          >
            {pending.length}
          </Badge>
        )}
      </div>

      {organization.sharing.enabled && (
        <form className="grid min-w-0 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,0.45fr)_auto]" onSubmit={submit}>
          <Field>
            <FieldLabel htmlFor="invite-email">{t("email")}</FieldLabel>
            <Input
              id="invite-email"
              type="email"
              autoComplete="email"
              placeholder="name@example.com"
              required
              value={email}
              disabled={busy}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="invite-role">
              {t("organizationRole")}
            </FieldLabel>
            <Select
              value={role}
              disabled={busy}
              onValueChange={(value) =>
                setRole(value === "admin" ? "admin" : "member")
              }
            >
              <SelectTrigger id="invite-role" />
              <SelectContent>
                <SelectItem index={0} value="member">
                  {t("member")}
                </SelectItem>
                {organization.role === "owner" && (
                  <SelectItem index={1} value="admin">
                    {t("admin")}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
          </Field>
          <BusyButton
            busy={pendingAction === "invite"}
            type="submit"
            variant="primary"
            leadingIcon={UserPlus01}
            disabled={busy}
            className="justify-self-start"
          >
            {t("invite")}
          </BusyButton>
        </form>
      )}

      {feedbackFor("invite")}

      {inviteUrl && (
        <Elevated
          offset={1}
          shadowLevel={2}
          id="invite-result"
          className={cn(shape.item, "grid gap-2 p-3")}
        >
          <p className={cn(typeClass("caption", "compact"), "text-muted-foreground")}>
            {t("copyLink")}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              ref={inviteLinkInput}
              aria-label={t("inviteLink")}
              readOnly
              value={inviteUrl}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button
              type="button"
              variant="secondary"
              leadingIcon={copyStatus === "copied" ? Check : Copy01}
              onClick={() => void copyInviteUrl()}
              className="shrink-0"
            >
              {t(copyStatus === "copied" ? "copied" : "copy")}
            </Button>
          </div>
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className={copyStatus === "manual" ? undefined : "sr-only"}
          >
            {copyStatus === "copied" ? (
              t("copied")
            ) : copyStatus === "manual" ? (
              <p>{t("copyManually")}</p>
            ) : null}
          </div>
        </Elevated>
      )}

      {pending.length > 0 ? (
        <FluidList className="-mx-3">
          {pending.map((invitation, index) => (
            <InvitationRow
              key={invitation.id}
              index={index}
              invitation={invitation}
              sharingEnabled={organization.sharing.enabled}
              busy={busy}
              pendingAction={pendingAction}
              t={t}
              perform={perform}
              send={send}
              api={api}
            />
          ))}
        </FluidList>
      ) : (
        <EmptyList>{t("noPendingInvitations")}</EmptyList>
      )}

      {feedbackFor("resend")}
      {feedbackFor("cancel")}
    </section>
  );
}
