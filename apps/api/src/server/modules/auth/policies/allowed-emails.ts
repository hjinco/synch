import { OIDC_PROVIDER_ID } from "../oidc/config";

export const SIGN_UP_EMAIL_NOT_ALLOWED = {
  code: "SIGN_UP_EMAIL_NOT_ALLOWED",
  message: "This email address is not allowed to sign up.",
} as const;

/**
 * True only for sign-ups the configured OIDC provider vouches for.
 *
 * Deliberately an allow-list keyed on BOTH method and provider id. Anything
 * unrecognized -- a new Better Auth plugin, a second OAuth provider, a future
 * member of the open-ended source.method union -- stays gated by
 * AUTH_ALLOWED_EMAILS. Inverting this into a deny-list reintroduces a silent
 * bypass, since the allowlist is the only gate on password sign-up.
 */
export function isAllowlistExemptSource(source: {
  method: string;
  oauth?: { providerId?: string } | undefined;
}): boolean {
  return source.method === "oauth" && source.oauth?.providerId === OIDC_PROVIDER_ID;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function parseAllowedEmails(value: string | undefined): ReadonlySet<string> | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  return new Set(value.split(",").map(normalizeEmail).filter(Boolean));
}

export function isEmailAllowed(email: string, allowedEmails: ReadonlySet<string>): boolean {
  return allowedEmails.has(normalizeEmail(email));
}

export function signInError(
  user: { email?: unknown; emailVerified?: boolean | null },
  source: { method: string; action: string; oauth?: { providerId?: string } },
  allowedEmails?: ReadonlySet<string>,
) {
  // Check provider verification on both initial sign-up and returning sign-in.
  if (source.method === "oauth" && user.emailVerified !== true) {
    return {
      error: "email_not_verified",
      errorDescription: "Verify your email with your sign-in provider before signing in.",
    };
  }
  if (source.action !== "create-user" || isAllowlistExemptSource(source) || !allowedEmails) return;
  if (typeof user.email === "string" && isEmailAllowed(user.email, allowedEmails)) return;
  return {
    error: SIGN_UP_EMAIL_NOT_ALLOWED.code,
    errorDescription: SIGN_UP_EMAIL_NOT_ALLOWED.message,
  };
}
