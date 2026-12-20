import { ArrowUpRight, Check, CheckCircle, LogOut01 } from "@untitledui/icons";
import { AppLink } from "@/components/app-link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useEffect, useState } from "react";
import {
  BusyButton,
  Spinner,
  Status,
  type StatusValue,
} from "../components/common";
import { AuthenticatedHeader } from "../components/authenticated-header";
import { ManagementHeader } from "../components/management-header";
import {
  ApiError,
  errorMessage,
  getSession,
  request,
  signOut,
  type User,
} from "../lib/api";
import { localUrl, signIn, supportedReturnUri } from "../lib/navigation";
import { cn } from "@/lib/utils";
import { useShape } from "@/lib/shape-context";
import { Elevated } from "@/lib/elevated";
import { typeClass } from "@/lib/size-context";
import type { MessageKey, PageProps } from "../lib/i18n";

type DeviceClient = "cli" | "obsidian" | "generic";

function resolveDeviceClient(
  clientId: string | null | undefined,
  returnUri: string,
): DeviceClient {
  if (clientId === "synch-cli") return "cli";
  if (clientId === "synch-obsidian-plugin") return "obsidian";
  if (!clientId && returnUri) return "obsidian";
  return "generic";
}

function clientKey(
  client: DeviceClient,
  keys: Record<DeviceClient, MessageKey<"device">>,
): MessageKey<"device"> {
  return keys[client];
}

export function DevicePage({ t, locale }: PageProps<"device">) {
  const shape = useShape();
  const [params] = useState(() => new URLSearchParams(location.search));
  const code = (params.get("user_code") ?? "")
    .trim()
    .replaceAll("-", "")
    .toUpperCase();
  const displayCode =
    code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
  const returnUri = supportedReturnUri(params.get("return_uri"));
  const vaultsUrl = localUrl("/vaults", locale);
  const [user, setUser] = useState<User | null>(null);
  const [identity, setIdentity] = useState("");
  const [client, setClient] = useState<DeviceClient>(() =>
    returnUri ? "obsidian" : "generic",
  );
  const [deviceStatus, setDeviceStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusValue>({
    message: t("checkingSession"),
  });

  useEffect(() => {
    document.title = t(
      clientKey(client, {
        cli: "cliPageTitle",
        obsidian: "obsidianPageTitle",
        generic: "pageTitle",
      }),
    );
  }, [client, t]);

  useEffect(() => {
    const controller = new AbortController();
    async function initialize() {
      try {
        const session = await getSession(
          t("unableToCheckSession"),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const account = session?.user?.email || session?.user?.name;
        if (!account || !session?.user) {
          signIn(locale);
          return;
        }
        setUser(session.user);
        setIdentity(t("loggedInAs", { account }));
        if (!code) {
          setStatus({ message: t("openFromClient") });
          return;
        }
        setStatus({ message: t("checkingDevice") });
        const result = await request<{
          status: string;
          client_id?: string | null;
        }>(`/v1/auth/device?user_code=${encodeURIComponent(code)}`, {
          fallback: t("invalidCode"),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const resolvedClient = resolveDeviceClient(result.client_id, returnUri);
        setClient(resolvedClient);
        setDeviceStatus(result.status);
        setStatus(
          result.status === "approved"
            ? {
                message: t(
                  clientKey(resolvedClient, {
                    cli: "cliApproved",
                    obsidian: "approved",
                    generic: "genericApproved",
                  }),
                ),
                tone: "success",
              }
            : result.status === "denied"
              ? {
                  message: t(
                    clientKey(resolvedClient, {
                      cli: "cliDenied",
                      obsidian: "denied",
                      generic: "genericDenied",
                    }),
                  ),
                  tone: "error",
                }
              : result.status === "pending"
                ? {
                    message: t(
                      clientKey(resolvedClient, {
                        cli: "cliHint",
                        obsidian: "hint",
                        generic: "genericHint",
                      }),
                    ),
                  }
                : { message: t("invalidOrConsumed"), tone: "error" },
        );
      } catch (error) {
        if (!controller.signal.aborted)
          setStatus({
            message: errorMessage(error, t("unableToLoad")),
            tone: "error",
          });
      }
    }
    void initialize();
    return () => controller.abort();
  }, [code, locale, returnUri, t]);

  async function decide(decision: "approve" | "deny") {
    if (busy || !code || deviceStatus !== "pending") return;
    setBusy(true);
    setStatus({
      message: t(
        decision === "approve"
          ? clientKey(client, {
              cli: "cliApproving",
              obsidian: "approving",
              generic: "genericApproving",
            })
          : "denying",
      ),
    });
    try {
      await request(`/v1/auth/device/${decision}`, {
        method: "POST",
        body: { userCode: code },
        fallback: t("unableToUpdate"),
      });
      setDeviceStatus(decision === "approve" ? "approved" : "denied");
      setStatus({
        message: t(
          decision === "approve"
            ? clientKey(client, {
                cli: "cliApproved",
                obsidian: "approved",
                generic: "genericApproved",
              })
            : clientKey(client, {
                cli: "cliDenied",
                obsidian: "denied",
                generic: "genericDenied",
              }),
        ),
        tone: decision === "approve" ? "success" : "error",
      });
    } catch (error) {
      setStatus({
        message:
          error instanceof ApiError
            ? error.message
            : t("apiUnavailableWithHint"),
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function switchAccount() {
    if (busy) return;
    setBusy(true);
    try {
      await signOut(t("unableToSignOut"));
      setUser(null);
      setIdentity("");
      setDeviceStatus("");
      signIn(locale);
    } catch (error) {
      setStatus({
        message: errorMessage(error, t("unableToSignOut")),
        tone: "error",
      });
      setBusy(false);
    }
  }

  const checking = !deviceStatus && !status.tone && Boolean(!identity || code);
  const showRecovery =
    !checking && deviceStatus !== "pending" && (!code || status.tone === "error");
  const title = t(
    clientKey(client, {
      cli: "cliTitle",
      obsidian: "title",
      generic: "genericTitle",
    }),
  );
  const approveLabel = t(
    clientKey(client, {
      cli: "cliApprove",
      obsidian: "approve",
      generic: "genericApprove",
    }),
  );

  return (
    <>
      <AuthenticatedHeader
        activeRoute="device"
        locale={locale}
        t={t}
        user={user}
        disabled={busy}
      />
      <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 sm:px-6 max-w-[432px] justify-center py-8 sm:py-12">
        <ManagementHeader title={title} />
      <div className="grid gap-3">
        {identity && (
          <Elevated
            offset={1}
            shadowLevel={2}
            className={cn(
              shape.item,
              "flex flex-wrap items-center justify-between gap-2 px-3 py-2",
            )}
          >
            <p
              id="identity"
              className={cn(
                typeClass("body", "compact"),
                "flex min-w-0 items-center gap-2 wrap-anywhere text-foreground",
              )}
            >
              <CheckCircle
                width={15}
                height={15}
                strokeWidth={1.75}
                className="shrink-0 text-[color:var(--success)]"
                aria-hidden="true"
              />
              <span>{identity}</span>
            </p>
            <div className="flex shrink-0 items-center gap-2">
              {displayCode && <Badge>{displayCode}</Badge>}
              <Button
                type="button"
                variant="ghost"
                size="compact"
                trailingIcon={LogOut01}
                disabled={busy}
                onClick={() => void switchAccount()}
              >
                {t("switchAccount")}
              </Button>
            </div>
          </Elevated>
        )}

        <Status {...status} />

        {checking && (
          <div className="flex items-center justify-center py-1" aria-hidden="true">
            <Spinner />
          </div>
        )}

        {showRecovery && (
          <Button variant="tertiary" asChild className="w-full">
            <AppLink href={vaultsUrl}>{t("goToVaults")}</AppLink>
          </Button>
        )}

        {deviceStatus === "pending" && (
          <div
            id="approval-panel"
            className="grid gap-2.5 pt-1 sm:grid-cols-2"
          >
            <BusyButton
              id="approve-button"
              busy={busy}
              type="button"
              variant="primary"
              leadingIcon={Check}
              className="w-full"
              disabled={busy}
              onClick={() => void decide("approve")}
            >
              {approveLabel}
            </BusyButton>
            <Button
              id="deny-button"
              type="button"
              variant="tertiary"
              className="w-full"
              disabled={busy}
              onClick={() => void decide("deny")}
            >
              {t("deny")}
            </Button>
          </div>
        )}

        {deviceStatus === "approved" && client === "obsidian" && returnUri && (
          <div id="return-panel" className="grid gap-2.5 pt-1">
            <Button
              variant="primary"
              trailingIcon={ArrowUpRight}
              asChild
              className="w-full"
            >
              <a id="return-button" href={returnUri}>
                {t("returnToObsidian")}
              </a>
            </Button>
            <p
              className={cn(
                typeClass("caption", "compact"),
                "text-center text-muted-foreground",
              )}
            >
              {t("returnHint")}
            </p>
          </div>
        )}
      </div>

    </main>
    </>
  );
}
