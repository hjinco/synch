import { parseAccept } from "hono/utils/accept";
import type { Hono } from "hono";
import type { AuthProviders } from "./data";

export function registerAuthPageRoutes(app: Hono, providers: AuthProviders) {
  app.on("GET", ["/signin", "/signin/", "/signup", "/signup/"], async (c) => {
    const { default: start } = await import("../../../../../generated/server/server.js");
    c.header("Cache-Control", "no-store");
    const languages = parseAccept(c.req.header("accept-language") ?? "")
      .filter(({ q }) => q > 0)
      .map(({ type }) => type);
    return start.fetch(c.req.raw, { context: { providers, languages } });
  });
}
