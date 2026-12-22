import { Mail01 } from "@untitledui/icons";
import { Button } from "@/components/ui/button";
import { Banner, BannerActions, BannerDescription, BannerTitle } from "@/components/ui/banner";
import { Badge } from "@/components/ui/badge";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { AuthProviders } from "../../../src/server/modules/auth/pages/data";
import { useEffect, useState, type SubmitEvent } from "react";
import {
  BusyButton,
  COLLAPSED_LIVE_REGION_CLASS,
  PageHeader,
  Status,
  type StatusValue,
} from "../components/common";
import { ProviderIcon } from "../components/provider-icon";
import { ApiError, getSession, request } from "../lib/api";
import { authReturnTo, authSwitchPath, localUrl } from "../lib/navigation";
import { cn } from "@/lib/utils";
import { typeClass } from "@/lib/size-context";
import type { PageProps } from "../lib/i18n";
import { readLastLoginMethod } from "../lib/last-login-method";
import { consumeDeletionNotice } from "../lib/account-deletion";

const GoogleIcon = ({ size, className }: { size?: number; className?: string }) => (
  <ProviderIcon provider="google" size={size} className={className} />
);
const GitHubIcon = ({ size, className }: { size?: number; className?: string }) => (
  <ProviderIcon provider="github" size={size} className={className} />
);
const OidcIcon = ({ size, className }: { size?: number; className?: string }) => (
  <ProviderIcon provider="oidc" size={size} className={className} />
);

function callbackErrorMessage(
  t: PageProps<"signin" | "signup">["t"],
  error: string | null,
): string {
  if (error === null) return "";
  if (error === "email_not_verified") return t("socialEmailNotVerified");
  if (error === "account_not_linked") return t("socialAccountNotLinked");
  return t("socialFailed");
}

export function AuthPage({
  mode,
  t,
  locale,
  providers,
  search = location.search,
}: PageProps<"signin" | "signup"> & { mode: "signin" | "signup"; providers: AuthProviders; search?: string }) {
  const signup = mode === "signup";
  const [lastLoginMethod, setLastLoginMethod] = useState<ReturnType<typeof readLastLoginMethod>>(null);
  const [interactive, setInteractive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<StatusValue>(() => ({
    message: callbackErrorMessage(
      t,
      new URLSearchParams(search).get("error"),
    ),
    tone: "error",
  }));
  const [verificationEmail, setVerificationEmail] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [resending, setResending] = useState(false);
  const [resendStatus, setResendStatus] = useState<StatusValue>({
    message: "",
  });

  useEffect(() => {
    setLastLoginMethod(readLastLoginMethod());
    setInteractive(true);
  }, []);

  useEffect(() => {
    if (signup) return;
    if (consumeDeletionNotice()) setStatus({ message: t("accountDeleted"), tone: "success" });
    const controller = new AbortController();
    void getSession(t("requestFailed"), controller.signal)
      .then((session) => {
        if (!controller.signal.aborted && session?.user)
          location.assign(authReturnTo(locale));
      })
      .catch(() => {
        /* Explicit submission surfaces connectivity errors. */
      });
    return () => controller.abort();
  }, [signup, search, locale, t]);

  useEffect(() => {
    if (!cooldown) return;
    const timer = window.setTimeout(
      () => setCooldown((value) => value - 1),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  function verify(email: string) {
    setVerificationEmail(email);
    setStatus({ message: "" });
    setCooldown(30);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || verificationEmail) return;
    const returnTo = authReturnTo(locale);
    const body = Object.fromEntries(
      new FormData(event.currentTarget).entries(),
    );
    const email = typeof body.email === "string" ? body.email : "";
    setBusy(true);
    setStatus({ message: t(signup ? "creatingAccount" : "loggingIn") });
    try {
      const result = await request<{ token?: string | null }>(
        `/v1/auth/${signup ? "sign-up" : "sign-in"}/email`,
        {
          method: "POST",
          body: { ...body, callbackURL: returnTo },
          redirectUnauthorized: false,
          fallback: t(signup ? "accountCreationFailed" : "authFailed"),
        },
      );
      if (signup && result?.token === null) {
        verify(email);
        return;
      }
      setStatus({
        message: t(signup ? "createdRedirecting" : "loggedInRedirecting"),
      });
      location.assign(returnTo);
    } catch (error) {
      if (error instanceof ApiError) {
        if (
          !signup &&
          (error.code === "EMAIL_NOT_VERIFIED" ||
            /verify|verified/i.test(error.message))
        )
          verify(email);
        else
          setStatus({
            message:
              error.code === "SIGN_UP_EMAIL_NOT_ALLOWED"
                ? t("emailNotAllowed")
                : error.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"
                  ? t("alreadyRegistered")
                  : !signup && error.code === "INVALID_EMAIL_OR_PASSWORD"
                    ? t("invalidCredentials")
                    : error.message,
            tone: "error",
          });
      } else setStatus({ message: t("apiUnavailableWithHint"), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function signInWithSocialProvider(provider: string) {
    if (busy) return;
    const returnTo = authReturnTo(locale);
    setBusy(true);
    setStatus({ message: "" });
    try {
      const result = await request<{ url: string }>(
        "/v1/auth/sign-in/social",
        {
          method: "POST",
          body: {
            provider,
            callbackURL: returnTo,
            errorCallbackURL: localUrl(signup ? "/signup" : "/signin", locale, {
              return_to: returnTo,
            }),
            disableRedirect: true,
          },
          redirectUnauthorized: false,
          fallback: t("socialFailed"),
        },
      );
      if (!result?.url) throw new Error("Missing authorization URL");
      location.assign(result.url);
    } catch {
      setStatus({ message: t("socialFailed"), tone: "error" });
      setBusy(false);
    }
  }

  async function resend() {
    if (resending || cooldown || !verificationEmail) return;
    setResending(true);
    setResendStatus({ message: t("sending") });
    try {
      await request("/v1/auth/send-verification-email", {
        method: "POST",
        body: { email: verificationEmail, callbackURL: authReturnTo(locale) },
        fallback: t("failedToResend"),
        redirectUnauthorized: false,
      });
      setResendStatus({ message: t("resent") });
      setCooldown(30);
    } catch (error) {
      setResendStatus({
        message:
          error instanceof ApiError ? error.message : t("apiUnavailable"),
        tone: "error",
      });
    } finally {
      setResending(false);
    }
  }

  const disabled = busy || Boolean(verificationEmail);
  const externalProviders = [];
  if (providers.google === true) {
    externalProviders.push({ method: "google", id: "google", icon: GoogleIcon, label: t("continueWithGoogle") });
  }
  if (providers.github === true) {
    externalProviders.push({ method: "github", id: "github", icon: GitHubIcon, label: t("continueWithGitHub") });
  }
  if (providers.oidc) {
    externalProviders.push({
      method: "oidc",
      id: providers.oidc.providerId,
      icon: OidcIcon,
      label: t("continueWithProvider", { name: providers.oidc.name }),
    });
  }
  const emailAndPassword = providers.emailAndPassword;
  const hasExternalProviders = externalProviders.length > 0;
  const noSignInMethods = !emailAndPassword && !hasExternalProviders;

  const lastUsedBadge = (
    <>
      {" "}
      <Badge color="accent">
        {t("lastUsed")}
      </Badge>
    </>
  );

  return (
    <main className="mx-auto flex w-full min-w-0 flex-1 flex-col px-4 sm:px-6 max-w-[368px] justify-center py-8 sm:py-12">
      <PageHeader title={t("title")} showIcon={false} />
      <form
        method="post"
        id={signup ? "sign-up-form" : "sign-in-form"}
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        {hasExternalProviders && (
          <div className="flex flex-col gap-2">
            {externalProviders.map(({ method, id, icon, label }) => (
              <Button
                key={method}
                type="button"
                variant="secondary"
                leadingIcon={icon}
                className="w-full"
                disabled={!interactive || busy}
                onClick={() => void signInWithSocialProvider(id)}
              >
                {label}
                {lastLoginMethod === method && lastUsedBadge}
              </Button>
            ))}
          </div>
        )}

        {hasExternalProviders && emailAndPassword && (
          <div className="my-0.5 h-px bg-border/70" aria-hidden="true" />
        )}

        {emailAndPassword && signup && (
          <Field>
            <FieldLabel htmlFor="name">{t("name")}</FieldLabel>
            <Input
              id="name"
              name="name"
              required
              autoComplete="name"
              disabled={disabled}
            />
          </Field>
        )}
        {emailAndPassword && (
          <>
            <Field>
              <FieldLabel htmlFor="email">{t("email")}</FieldLabel>
              <Input
                type="email"
                id="email"
                name="email"
                required
                autoComplete="email"
                placeholder="you@example.com"
                disabled={disabled}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="password">{t("password")}</FieldLabel>
              <Input
                type="password"
                id="password"
                name="password"
                required
                autoComplete={signup ? "new-password" : "current-password"}
                placeholder="••••••••"
                disabled={disabled}
              />
            </Field>
          </>
        )}
        {noSignInMethods && (
          <Status
            id="no-sign-in-methods"
            message={t("noSignInMethods")}
            tone="error"
          />
        )}
        <Status {...status} />
        {emailAndPassword && (
          <BusyButton
            busy={busy}
            type="submit"
            disabled={!interactive || disabled}
            variant="primary"
            className="mt-1 w-full"
          >
            {t(
              verificationEmail
                ? signup
                  ? "emailSent"
                  : "verificationRequiredButton"
                : "submit",
            )}
          </BusyButton>
        )}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={verificationEmail ? "w-full" : COLLAPSED_LIVE_REGION_CLASS}
        >
          {verificationEmail && (
            <Banner id="success-container" icon={Mail01} role="none">
              <BannerTitle>{t(signup ? "checkEmail" : "verificationRequired")}</BannerTitle>
              <BannerDescription>
                {signup ? (
                  <>
                    {t("sentPrefix")} <strong>{verificationEmail}</strong>{t("sentSuffix")}
                  </>
                ) : (
                  t("checkInbox")
                )}
              </BannerDescription>
              <BannerActions>
                <BusyButton
                  id="resend-button"
                  type="button"
                  variant="tertiary"
                  busy={resending}
                  disabled={resending || cooldown > 0}
                  onClick={() => void resend()}
                >
                  {cooldown
                    ? t("resendAvailableIn", { seconds: cooldown })
                    : t("resendVerification")}
                </BusyButton>
              </BannerActions>
            </Banner>
          )}
        </div>
        <Status {...resendStatus} id="resend-message" />
      </form>
      <p className={cn(typeClass("caption"), "mt-4 text-center text-muted-foreground")}>
        <a
          className="text-foreground underline-offset-4 hover:underline"
          href={authSwitchPath(signup ? "/signin" : "/signup", locale, search)}
        >
          {t(signup ? "signIn" : "signUp")}
        </a>
      </p>
    </main>
  );
}
