import { expect, it } from "bun:test";
import { env } from "cloudflare:workers";

it("has a fresh D1 database", async () => {
  const db = (env as { DB: D1Database }).DB;
  // cases.ts also inserts this primary key.
  await db.prepare("INSERT INTO sample VALUES (2)").run();
  expect(await db.prepare("SELECT count(*) AS n FROM sample").first("n")).toBe(1);
});
