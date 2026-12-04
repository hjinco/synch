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
Existing Community installations can load the Worker through `src/index.ts`.
The sync testkit uses `src/self-host.ts` to launch Node across checkout versions.

`test/unit/architecture.test.ts` checks module boundaries, policies and target isolation.

### Sharing

`src/server/composition/sharing.ts` selects the store and email
adapter. `src/server/modules/sharing/service.ts` binds the public methods of these
focused services:

- `authorization.ts`: organization membership, manager privileges and key-setup access.
- `organization-service.ts`: organization views, names and member changes.
- `invitation-service.ts`: recipient checks, seat reservations and delivery cooldowns.
- `key-request-service.ts`: enrollment/recovery, approval and encrypted wrapper completion.
- `refresh.ts`: durable refresh retries and expired-request cleanup.

`SharingAccess` separately enforces active enrollment before sync token issuance.
Key setup may admit a pending member; sync must not. Preserve that distinction.
The server stores and transfers encrypted envelopes, never plaintext vault keys.
Membership and wrapper changes retain the store's conditional writes and batches.
Refresh completion must match the queued revision so it cannot erase newer work.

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
