import { createMiddleware } from "hono/factory";

export function createRequireTrustedWriteOrigin(trustedOrigins: readonly string[]) {
  return createMiddleware(async (c, next) => {
    if (!c.req.header("authorization")?.startsWith("Bearer ")) {
      const origin = c.req.header("origin");
      if (!origin || !trustedOrigins.includes(origin)) {
        return c.json({ error: "invalid_origin", message: "Request origin is not trusted" }, 403);
      }
    }
    await next();
  });
}
