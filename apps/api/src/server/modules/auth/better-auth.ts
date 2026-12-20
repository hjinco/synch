import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { BetterAuthPlugin } from "better-auth";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  bearer,
  deviceAuthorization,
  genericOAuth,
  lastLoginMethod,
  organization,
} from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { serialize } from "hono/utils/cookie";

import type { AppDb } from "../../db/client";
import * as schema from "../../db/d1";
import { readDefaultOrganizationIdForUser } from "../../db/default-organization";
import { oidcAccountId } from "./oidc/account-id";
import { recordOidcDiagnostic, shouldEmitOidcDiagnostic } from "./oidc/diagnostics";
import {
  signInError,
  parseAllowedEmails,
  SIGN_UP_EMAIL_NOT_ALLOWED,
} from "./policies/allowed-emails";
import type { OidcProviderConfig } from "./oidc/config";
import { defaultOrganizationSlug } from "./policies/organization";

import type { EmailSender } from "../../platform/email";

export type AuthFeatureConfig = {
  baseURL: string;
  trustedOrigins: string[];
  emailVerification: "required" | "disabled";
  devMode: boolean;
  secret?: string;
  email?: EmailSender;
  emailFrom?: string;
  allowedEmails?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  githubClientId?: string;
  githubClientSecret?: string;
  /** Registers the `generic-oauth` plugin against this provider when present. */
  oidc?: OidcProviderConfig;
  /**
   * Toggles the `emailAndPassword` provider. Left unset, email/password stays
   * enabled -- the historical default.
   */
  emailAndPassword?: "enabled" | "disabled";
};

export type AuthPlugin = BetterAuthPlugin;
export type BetterAuthConfig = AuthFeatureConfig & {
  plugins?: AuthPlugin[];
};

/** Auth lifetime for signed-in clients (bearer token and cookies). */
const SESSION_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 30;
const LAST_LOGIN_METHOD_COOKIE = "better-auth.last_used_login_method";

export function createBetterAuth(db: AppDb, config: BetterAuthConfig) {
  const emailVerification = createEmailVerificationConfig(config);
  const allowedEmails = parseAllowedEmails(config.allowedEmails);
  const auth = betterAuth({
    socialProviders: {
      google: optionalOAuthProvider(
        config.baseURL,
        "google",
        config.googleClientId,
        config.googleClientSecret,
      ),
      github: optionalOAuthProvider(
        config.baseURL,
        "github",
        config.githubClientId,
        config.githubClientSecret,
      ),
    },
    baseURL: new URL(config.baseURL).origin,
    basePath: "/v1/auth",
    secret: config.secret,
    database: drizzleAdapter(db, {
      provider: "sqlite",
      schema,
    }),
    trustedOrigins: config.trustedOrigins,
    emailAndPassword: {
      enabled: config.emailAndPassword !== "disabled",
      requireEmailVerification: config.emailVerification === "required" && !config.devMode,
    },
    emailVerification,
    account: {
      accountLinking: {
        // Community deployments disable email verification and restrict sign-up
        // with an allowlist. Provider-verified email is still required to link.
        requireLocalEmailVerified: config.emailVerification === "required",
      },
    },
    user: {
      validateUserInfo: async ({ user, source }) => {
        const rejection = signInError(user, source, allowedEmails);
        if (rejection?.error === SIGN_UP_EMAIL_NOT_ALLOWED.code) {
          // Never log the submitted address.
          const key = `allowlist-rejection:${rejection.error}:${source.method}`;
          if (shouldEmitOidcDiagnostic(key)) {
            recordOidcDiagnostic(key, { code: rejection.error, method: source.method });
          }
        }
        return rejection;
      },
    },
    session: {
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const body: unknown = ctx.body;
        if (
          !body ||
          typeof body !== "object" ||
          !("email" in body) ||
          typeof body.email !== "string"
        )
          return;
        const existing = await ctx.context.internalAdapter.findUserByEmail(
          body.email.toLowerCase(),
        );
        if (existing) {
          // Return an explicit error even when email verification is required;
          // Better Auth otherwise responds as if it sent a verification email.
          throw APIError.from("UNPROCESSABLE_ENTITY", {
            code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
            message: "This email is already registered. Please sign in instead.",
          });
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (await readDefaultOrganizationIdForUser(db, user.id)) {
              return;
            }

            await auth.api.createOrganization({
              body: {
                name: "Personal Organization",
                slug: defaultOrganizationSlug(user.id),
                userId: user.id,
                keepCurrentActiveOrganization: true,
              },
            });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const organizationId = await readDefaultOrganizationIdForUser(db, session.userId);
            if (!organizationId) {
              return;
            }

            return {
              data: {
                ...session,
                activeOrganizationId: organizationId,
              },
            };
          },
          after: async (session) => {
            if (typeof session.activeOrganizationId === "string" && session.activeOrganizationId) {
              return;
            }

            const organizationId = await readDefaultOrganizationIdForUser(db, session.userId);
            if (!organizationId) {
              return;
            }

            await setSessionActiveOrganization(db, session.id, organizationId);
          },
        },
      },
    },
    plugins: [
      organization({ organizationLimit: 1 }),
      lastLoginMethod({
        cookieName: LAST_LOGIN_METHOD_COOKIE,
        // Managed email sign-up creates a session only after verification.
        customResolveMethod: (ctx) => (ctx.path === "/verify-email" ? "email" : null),
      }),
      ...(config.oidc
        ? [
            genericOAuth({
              config: [
                {
                  providerId: config.oidc.providerId,
                  clientId: config.oidc.clientId,
                  clientSecret: config.oidc.clientSecret,
                  discoveryUrl: config.oidc.discoveryUrl,
                  scopes: config.oidc.scopes,
                  pkce: true,
                  requireIdTokenVerification: true,
                  accountSubject: ({ tokens }) => oidcAccountId(tokens.idToken),
                },
              ],
            }),
          ]
        : []),
      ...(config.plugins ?? []),
      bearer(),
      deviceAuthorization({
        verificationUri: getDeviceVerificationUri(config.baseURL),
        schema: {},
      }),
    ],
  });

  return auth;
}

export type BetterAuth = ReturnType<typeof createBetterAuth>;

export async function clearDeletedAccountCookies(auth: BetterAuth, headers: Headers) {
  const response = await auth.api.signOut({ headers, asResponse: true });
  // Ordinary sign-out keeps the login hint. Account deletion also removes it
  // using the same cookie scope as the lastLoginMethod plugin.
  const { domain, path, secure } = (await auth.$context).authCookies.sessionToken.attributes;
  return [
    ...response.headers.getSetCookie(),
    serialize(LAST_LOGIN_METHOD_COOKIE, "", { domain, path, secure, maxAge: 0 }),
  ];
}

async function setSessionActiveOrganization(
  db: AppDb,
  sessionId: string,
  organizationId: string,
): Promise<void> {
  await db
    .update(schema.session)
    .set({ activeOrganizationId: organizationId })
    .where(eq(schema.session.id, sessionId));
}

function createEmailVerificationConfig(config: AuthFeatureConfig) {
  if (config.emailVerification === "disabled" || config.devMode) {
    return undefined;
  }

  if (!config.email) {
    throw new Error("Email delivery is required when email verification is enabled.");
  }
  if (!config.emailFrom) {
    throw new Error("AUTH_EMAIL_FROM is required when email verification is enabled.");
  }

  const email = config.email;
  const emailFrom = config.emailFrom;

  return {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }: { user: { email: string }; url: string }) => {
      const subject = "Verify your Synch email";
      const text = [
        "Verify your Synch email address by opening this link:",
        "",
        url,
        "",
        "If you did not create a Synch account, you can ignore this email.",
      ].join("\n");
      const html = [
        "<p>Verify your Synch email address by opening this link:</p>",
        `<p><a href="${escapeHtml(url)}">Verify email</a></p>`,
        `<p>${escapeHtml(url)}</p>`,
        "<p>If you did not create a Synch account, you can ignore this email.</p>",
      ].join("");

      await email.send({
        from: emailFrom,
        to: user.email,
        subject,
        text,
        html,
      });
    },
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function getDeviceVerificationUri(baseURL: string): string {
  return new URL("/device", baseURL).toString();
}

function optionalOAuthProvider(
  baseURL: string,
  provider: "google" | "github",
  id?: string,
  secret?: string,
) {
  const clientId = id?.trim();
  const clientSecret = secret?.trim();
  return clientId && clientSecret
    ? {
        clientId,
        clientSecret,
        // Used for both the authorization request and the token exchange.
        redirectURI: new URL(`/v1/auth/callback/${provider}`, baseURL).toString(),
      }
    : undefined;
}
