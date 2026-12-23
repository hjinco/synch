import type { Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import { apiError } from "../../http/errors";
import {
  createEnsureAuthenticatedSession,
  type AuthenticatedSessionVariables,
} from "../../platform/http/authenticated-session";
import type { SessionReader } from "../auth";
import type { AccountService } from "./service";

const confirmation = z.strictObject({
  confirmUserId: z.string().min(1),
  confirmEmail: z.string().trim().min(1),
});

function identity({ authSession, user }: AuthenticatedSessionVariables) {
  return { userId: user.id, sessionId: authSession.id, email: user.email };
}

export function registerAccountRoutes(
  app: Hono,
  deps: {
    account: AccountService;
    sessionReader: SessionReader;
    requireTrustedWriteOrigin: MiddlewareHandler;
    clearSessionCookies: (headers: Headers) => Promise<string[]>;
  },
) {
  const signedIn = createEnsureAuthenticatedSession(deps.sessionReader);
  const browser: MiddlewareHandler = async (c, next) => {
    c.header("Cache-Control", "no-store");
    // Device authorizations issued to the CLI and plugin are not web logins.
    if (c.req.header("authorization")) {
      throw apiError(403, "browser_required", "Use a browser session to manage your account");
    }
    await next();
  };

  app.get("/v1/account/deletion", browser, signedIn, async (c) =>
    c.json(await deps.account.status(identity(c.var))),
  );

  app.delete("/v1/account", browser, deps.requireTrustedWriteOrigin, signedIn, async (c) => {
    const parsed = confirmation.safeParse(await c.req.raw.json().catch(() => null));
    if (!parsed.success)
      throw apiError(400, "bad_request", "Account ID and email confirmation are required");
    const current = identity(c.var);
    // Another tab may have registered a new account with the same email.
    if (parsed.data.confirmUserId !== current.userId) {
      throw apiError(409, "deletion_blocked", "The signed-in account has changed");
    }
    await deps.account.remove(current, parsed.data.confirmEmail);
    // All sessions were already removed in the account transaction.
    try {
      for (const cookie of await deps.clearSessionCookies(c.req.raw.headers)) {
        c.header("Set-Cookie", cookie, { append: true });
      }
    } catch {
      console.error("Unable to expire browser cookies after account deletion");
    }
    return c.body(null, 204);
  });
}
