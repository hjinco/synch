import { WorkerEntrypoint } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "@cloudflare/workers-utils/apply-d1-migrations";

type Env = { DB: D1Database; TEST_MIGRATIONS: D1Migration[] };

export function createRunner(load: () => Promise<unknown>) {
  return class TestRunner extends WorkerEntrypoint<Env> {
    async fetch(request: Request) {
      try {
        // Load timer shims and test fixtures inside an I/O context.
        const suite = await import("./suite");
        await load();
        if (request.method === "GET") return Response.json(suite.list());
        if (request.method === "PUT") {
          await applyD1Migrations(this.env.DB, this.env.TEST_MIGRATIONS);
        } else {
          await suite.run(await request.json() as number);
        }
        return new Response(null, { status: 204 });
      } catch (error) {
        const errors = error instanceof AggregateError ? error.errors : [error];
        const message = errors.map(e => e instanceof Error ? e.stack ?? e.message : String(e)).join("\n");
        return new Response(message, { status: 500 });
      }
    }
  };
}
