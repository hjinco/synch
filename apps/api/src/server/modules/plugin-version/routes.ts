import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { z } from "zod";

import { checkObsidianPluginVersion, isStrictSemver } from "./policy";

const versionCheckQuerySchema = z.object({
  version: z.string().refine(isStrictSemver, {
    message: "version must be a strict x.y.z version",
  }),
});

// Only legacy plugins use this endpoint. Current clients send their version in hello.
export function registerPluginVersionRoutes(app: Hono): void {
  app.get(
    "/v1/obsidian-plugin/version-check",
    zValidator("query", versionCheckQuerySchema),
    (c) => {
      const { version } = c.req.valid("query");

      c.header("Cache-Control", "no-store");
      return c.json(checkObsidianPluginVersion(version));
    },
  );
}
