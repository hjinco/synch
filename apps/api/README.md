# Synch API

The same application runs on Cloudflare Workers and self-hosted Node. Keep
business decisions shared; put platform-specific I/O and lifecycle behavior in
adapters and runtime entrypoints.

## Code map

| Location | Responsibility |
| --- | --- |
| `src/server/modules/` | Auth, billing, subscriptions, vaults, sharing, sync transport, plugin versions and redirects |
| `src/server/engine/` | Per-vault state, mutations, history, blob accounting, connections and maintenance |
| `src/server/composition/` | Connect the API and coordinator to the supplied policies, storage and transport |
| `src/server/http/`, `src/server/platform/` | Common HTTP routes, error handling and shared utilities |
| `src/server/db/`, `drizzle/`, `drizzle-do/` | Shared schemas and migrations |
| `src/deploy/targets/` | Entrypoints for Cloudflare Managed, Cloudflare Community and Node Community |
| `src/deploy/runtimes/` | Cloudflare and Node drivers, sockets, scheduling and lifecycle |
| `src/deploy/editions/` | Managed billing and subscription policy, Community signup and configured vault limits |
| `src/deploy/config/` | Shared environment parsing |
| `web/` | Account and vault management UI built into `public/` |

## Dependency boundaries

Group operations by feature. Keep policy functions independent of HTTP, databases
and provider SDKs. Share queries where operations need the same persistence rules.
Import other modules through their public entrypoints. The browser reads auth page
data through `modules/auth/pages/data`. Only Managed loads `modules/billing/managed`.

Each vault has one engine instance. The engine owns its SQLite transactions,
access decisions and maintenance work. It receives the access snapshot, plan
limits, token verifier and external storage through `createVaultEngine`.
The engine exposes grouped entry, blob, vault, connection, access and maintenance operations.
The sync module translates HTTP, WebSocket and coordinator requests and responses.
`server/composition` connects these operations to the engine and the account database.

Each entrypoint in `deploy/targets` combines an edition and a runtime. The default
Wrangler target serves Community. Managed selects its own Worker and queue consumers.
The updater migrates the old Community entrypoint before removing its wrapper.
The sync testkit launches the Node Community target directly and resolves the
older path only when testing a checkout that predates the target split.

`test/unit/architecture.test.ts` checks module boundaries, policies and target isolation.

See the [module guide](src/server/modules/README.md) for ownership, sharing rules,
and examples of tests at each boundary.

### Coordinator maintenance

`PersistentMaintenanceScheduler` owns durable job ordering, SQL, GC time buckets,
bounded draining and retry backoff for both runtimes. The Cloudflare adapter uses
Durable Object alarms; the Node adapter owns one process timer per vault. Runtime
code still owns request/alarm serialization and retries for failed alarm callbacks.
Node shutdown cancels the timer but leaves persisted jobs recoverable on restart.

The parity tests exercise both adapters against real SQLite. Preserve the early
return for an already-earlier job: scheduling from the mutation path should not
rewrite the same job or reset its alarm. See the
[vault engine guide](src/server/engine/README.md) for transaction, blob accounting,
purge and repair invariants, and the [billing guide](src/server/modules/billing/README.md) for
payment-provider boundaries.

## Self-hosted Cloudflare updates

In the repository created by **Deploy to Cloudflare**, run **Actions → Update
Synch server → Run workflow**. Existing installations download the latest updater
on each run. You can keep your current workflow.

The updater merges `wrangler.jsonc` with the
[Synch template](https://github.com/hjinco/synch/blob/main/apps/api/wrangler.jsonc).
It keeps your Community Worker name, routes, D1 database and R2 bucket. It
matches storage entries by binding name, so their order does not matter.

If you update manually, replace the old Community `main` path `src/index.ts`
with `src/deploy/targets/cloudflare-community/worker.ts`. Wrangler now owns
the web build. If you use a custom build command, make sure it runs
`pnpm run build:public` before Wrangler bundles the Worker.

On the first merge, check the Actions summary. The updater adds missing settings,
migrates the old Community entrypoint and keeps unrecognized local overrides.
It preserves each existing environment's `secrets.required` list, even if you
omitted it. If the summary flags a difference, compare the lists and configure
any additional secrets your deployment needs. New environments get the
template's list.

The updater saves the upstream template in `.github/self-host-sync.json`.
Later runs use this copy to distinguish your edits from changes to Synch defaults.

### Resolve a conflict

If the updater cannot merge a setting safely, it stops before changing any files.
Find the setting in the Actions summary and compare it with the template.

- If two bindings share a name in the same Worker, rename or remove the
  conflicting local binding and update its references. Variables and required
  secrets share the same namespace as storage and other bindings.
- To accept the upstream change, apply it to that setting in `wrangler.jsonc`.
- To keep an override after both sides changed, update only the corresponding
  field under `upstreamWrangler` in `.github/self-host-sync.json` to the new
  **upstream** value. If upstream removed the field, remove it there too.
  This records that you reviewed the change. Keep your override in `wrangler.jsonc`.
- If there is no saved template yet, reconcile conflicting schedules, Durable
  Object bindings or migrations with the template before retrying. Check existing
  migration tags before changing them.

Commit the resolution and rerun the workflow. Avoid copying the entire template
over your deployment configuration.

### Confirm a storage binding

When a saved template exists, the updater stops if upstream removes one binding
and adds another, or if a new binding name is already in use locally. Check which
D1 database or R2 bucket the Worker should use before retrying.

- **Rename an existing binding.** Change its `binding` in both `wrangler.jsonc`
  and the matching entry under `upstreamWrangler` in `.github/self-host-sync.json`.
  Keep all other fields in each entry so the updater can merge changes to defaults.
- **Reuse a local binding.** Add just its binding name, such as
  `{"binding": "ARCHIVE"}`, to the corresponding `d1_databases` or `r2_buckets`
  array under `upstreamWrangler`. Create the array if needed. If the local
  resource serves a different purpose, rename the local binding instead.
- **Confirm an unrelated removal and addition.** Verify that the removed binding
  is no longer needed, then remove its entry from both files. The updater can
  now add the new binding.

Keep deployment identifiers in `wrangler.jsonc`. Commit the changes and rerun
the workflow.

## Validation

Run from the repository root, using `pnpm`:

```sh
pnpm -C apps/api test:unit
pnpm -C apps/api test:integration:cloudflare
pnpm -C apps/api test:e2e:node
pnpm -C apps/api typecheck
```

Run these sequentially: unit and Node E2E commands rebuild `public/`, which the
Cloudflare suite serves as assets. A concurrent rebuild can invalidate its files.
Cloudflare tests use `vitest.config.mts` and the local environment settings; see
[`.env.example`](.env.example). Node tests provision isolated local services.

For frontend changes also run `pnpm -C apps/api test:web`. Build the affected
deployment targets when changing runtime wiring:

```sh
pnpm -C apps/api build:node
pnpm -C apps/api build:cloudflare:community
pnpm -C apps/api build:cloudflare:managed
```

Cloudflare build commands are dry runs. For changes likely to affect sync speed,
follow the [sync benchmark guide](../../benchmarks/sync/README.md) and compare the
working tree against the baseline sequentially on an otherwise idle machine.
