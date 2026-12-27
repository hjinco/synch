# Synch API

Cloudflare Workers and self-hosted Bun share application logic. Keep platform
I/O and lifecycle handling in runtime adapters. See the [module guide](src/server/modules/README.md)
for ownership and dependency rules.

## Self-hosted server

[Docker](DOCKER.md) includes Bun and uses the existing `/data` volume. For a local
checkout or standalone template, install Bun 1.5.0 globally alongside Node and
pnpm. The monorepo pins this version in `.bun-version`.
Run `pnpm -C apps/api dev:bun` with `apps/api/.env` configured. For production,
`pnpm -C apps/api build:bun` builds the public assets and server, then
`pnpm -C apps/api start` runs the bundle using the process environment.
Bun runs the build scripts. Keep Node installed for pnpm and Cloudflare tooling.

For an existing source install, switch `dev:node`, `build:node` and `start:node`
to `dev:bun`, `build:bun` and `start:bun`. Update any service manager that
directly starts the bundle to use `bun --no-env-file dist/server.mjs` with the
same working directory, environment and `DATA_DIR`. Docker runs a separate
bytecode-compiled executable with Bun embedded. The image includes the native
libSQL addon for its target architecture, migrations and public assets.

## Validation

Run these checks **sequentially** from the repository root. Unit and Bun E2E
tests rebuild `public/` while Cloudflare tests serve files from it. Type checking
requires Bun on your PATH at the version pinned in the root `.bun-version`.

```sh
pnpm -C apps/api test:unit
pnpm -C apps/api test:integration:cloudflare
pnpm -C apps/api test:e2e:bun
pnpm -C apps/api typecheck
```

Run `pnpm -C apps/api test:gc` for the focused GC suite. The planner tests
use plain values. Engine tests advance a virtual clock and use temporary SQLite
databases. A pass freezes expiry at its start and rechecks references inside
the claim transaction. New grace periods and retries start at claim time.

For UI changes, also run `pnpm -C apps/api test:web`.

### Cloudflare integration tests

Use `bun:test` in all suites, including shared helpers. Run the Cloudflare
suite from a monorepo checkout. On a fresh checkout, build the public assets
first with `pnpm -C apps/api build:public` if you skipped the unit tests.

```sh
pnpm test:api
pnpm test:api sharing/
pnpm test:api sync-do/routes.test.ts -t "fixed heartbeat"
```

Add `*.test.ts` files to the relevant [integration](test/integration) directory
(`auth`, `billing`, `sharing`, `sync-do`, `v3` or `vaults`). Cases in one file
share storage, so create fresh accounts and vaults for each case.

Use [Cloudflare helpers](test/helpers/cloudflare) for Worker bindings,
authenticated requests and WebSocket cleanup. See [vaults.test.ts](test/integration/vaults/vaults.test.ts)
for examples of `asUser` and `readJson`. [Coordinator fixtures](test/helpers/coordinator)
support storage and engine tests. Put V3 scenarios shared by Cloudflare and
the self-hosted server in [v3/checks](test/helpers/v3/checks).

[The Bun loader](../../packages/cloudflare-test/README.md) registers each case
with Bun and runs its body in the same workerd isolate as the managed Worker.
Each file gets fresh local bindings from [test/wrangler.jsonc](test/wrangler.jsonc).
The four Bun workers use [recorded file durations](test/cloudflare-timings.json)
to start long files early. To refresh the durations after changing the suite,
run `pnpm test:api --update-timings` without a file or name filter.

[Test setup](test/setup.ts) supplies test credentials and runs the vault client
in Bun. Import Durable Object and scheduled helpers from
`@synch/cloudflare-test/worker`. The standalone deployment needs no workspace
packages.

### Docker upgrade checks

From the repository root, build the candidate and run the same upgrade checks
as CI on the local Docker architecture. These checks create disposable volumes
and an isolated SeaweedFS bucket. They check encrypted notes, attachments,
version history, the existing login session and SQLite recovery after a kill.

```sh
pnpm build:wasm
docker build -f apps/api/Dockerfile -t synch-api:ci .
docker pull ghcr.io/hjinco/synch-api:latest
jq -r '.node[], .seaweedfs' tests/sync-e2e/docker/images.json | while read -r image; do
  docker pull "$image"
done
SYNC_UPGRADE_MATRIX=1 pnpm -C tests/sync-e2e test:docker-upgrade
```

For a single disk upgrade, omit `SYNC_UPGRADE_MATRIX` and set
`SYNC_UPGRADE_FROM_IMAGE` and `SYNC_UPGRADE_TO_IMAGE` to local image references.
The defaults are the locally cached `ghcr.io/hjinco/synch-api:latest` and
`synch-api:ci`. See [the rollout instructions](DOCKER.md#upgrading-a-node-installation-to-bun)
before changing a live installation.

## Cloudflare deployments

The default `wrangler.jsonc` deploys the Community Worker. The managed build,
development, deployment and D1 scripts select `wrangler.managed.jsonc` explicitly
and keep the existing Worker name `synch-api-managed`. For manual Wrangler commands
targeting that Worker, use `--config wrangler.managed.jsonc` in place of
`--env managed`. Local development uses `.dev.vars` if present, otherwise
Wrangler loads the default `.env` files. The managed scripts no longer
automatically select `.dev.vars.managed` or `.env.managed`.

## Self-hosted Cloudflare updates

In your deployment repository, select **Actions → Update Synch server → Run workflow**.
Review the summary for changes to required secrets. Existing environments keep
their own `secrets.required` lists, so configure any new secrets manually.

Keep deployment settings in `wrangler.jsonc`. The updater copies
`wrangler.managed.jsonc` from upstream on each update. It removes the old
`env.managed` block only when it matches the saved template. If the block differs
or no template exists, it stays local and the default Community deployment ignores it.

### Resolve a conflict

If the update stops with a Wrangler conflict, [open an issue](https://github.com/hjinco/synch/issues/new)
with the error message. Remove sensitive information and do not attach your configuration files.

If you resolve the conflict yourself, compare the flagged setting in `wrangler.jsonc`
with the template from the same revision the updater downloaded.
Keep your deployment identifiers. Replacing the entire file can point your
Worker at the wrong database or bucket.

- **Accept upstream** by applying the flagged change to `wrangler.jsonc`.
- **Keep a local override** by updating only the matching field under
  `upstreamWrangler` in `.github/self-host-sync.json` to the new upstream value.
  Delete that field there if upstream removed it.
- **Resolve duplicate names** by renaming the local binding and its references.
  Variables, required secrets and storage bindings share a namespace.
- **On the first update**, if no saved template exists, reconcile conflicting
  schedules, Durable Object bindings and migration tags directly in `wrangler.jsonc`.

### Confirm a storage binding

Verify which D1 database or R2 bucket the Worker should use before proceeding.
The updater matches resources by binding name.

- **Rename** the binding in both `wrangler.jsonc` and the saved `upstreamWrangler`
  entry. Preserve all other fields.
- **Reuse** an existing local resource by adding only its binding name, such as
  `{"binding":"ARCHIVE"}`, to the saved template's `d1_databases` or `r2_buckets` array.
- **Replace** an unrelated binding only after confirming it is unused. Remove
  its entry from both files so the updater can add the new binding.

Commit the resolution and rerun the workflow.
