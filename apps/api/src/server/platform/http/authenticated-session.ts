import { createMiddleware } from "hono/factory";

import type { AuthenticatedSession, AuthenticatedUser, SessionReader } from "../../modules/auth";
import { apiError } from "../../http/errors";

export type AuthenticatedSessionVariables = {
  user: AuthenticatedUser;
  authSession: AuthenticatedSession["session"];
};

/** Technical Hono adapter shared by HTTP features requiring a session. */
export function createEnsureAuthenticatedSession(sessionReader: SessionReader) {
  return createMiddleware<{
    Variables: AuthenticatedSessionVariables;
  }>(async (c, next) => {
    const request = c.req.raw;
    const data = await sessionReader.readSession({
      url: new URL(request.url),
      authorization: request.headers.get("authorization") ?? undefined,
      cookie: request.headers.get("cookie") ?? undefined,
    });
    if (!data) {
      throw apiError(401, "unauthorized", "authentication required");
    }
    c.set("user", data.user);
    c.set("authSession", data.session);
    await next();
  });
}
