# Cloudflare integration tests with Bun

Run `pnpm test:api` from the monorepo root after building the [API assets](../../apps/api/README.md#cloudflare-integration-tests).
Run `pnpm -C packages/cloudflare-test test` to check the loader itself. Its
fixtures run in child processes to verify error reporting, cleanup, name
filtering and storage isolation.

## Execution

1. [Bun's preload](../../apps/api/test/setup.ts) installs a loader for the
   integration files selected by [cloudflare.toml](../../apps/api/test/cloudflare.toml).
   Each Bun worker reads the Wrangler config and D1 migration files once.
   Bun handles discovery, filtering, timeouts, file parallelism and reporting.
2. For each file, `Bun.build` bundles the Worker, the tests and a separate
   test entrypoint in memory. Miniflare starts a fresh workerd instance with
   local bindings. The entrypoint returns the registered names and timeouts.
3. Bun's file-level `beforeAll` applies D1 migrations only if a case was
   selected. Bun sends one case at a time to the entrypoint over loopback. Test
   callbacks run next to the actual Worker so they can use native streams,
   WebSockets and Durable Object storage. The test-only subclass runs callbacks
   inside a Durable Object by passing an ID over RPC. No application routes
   or deployment entrypoints are modified.

Use `bun:test` for test definitions. Inside workerd, [suite.ts](src/suite.ts)
implements the subset used here with `expect`, `jest-mock` and Sinon timers.
It supports `describe`, `it`/`test`, `.each`, `beforeEach`, `afterEach`,
`onTestFinished`, spies, `vi.waitFor` and fake timeouts. Use `-t` to focus
a test. Check the adapter before using other Bun APIs in a Worker test.

The normal command uses `--parallel=4 --no-isolate` to reuse Bun's loader and
dependencies. Each file still gets its own workerd, D1, R2 and Durable Object
storage. A preload hook releases workerd even if every case was filtered out.
After a timeout the next case starts a fresh workerd with a migrated database.

Keep Wrangler, Miniflare and the Workers utilities aligned when upgrading.
The loader uses Wrangler's unstable Miniflare options API, a direct test
socket and workerd's test-only eviction API.
