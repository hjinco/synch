# `@synch/sync-client`

Use this package to sign in, manage remote vaults, share access and obtain sync
tokens. The host supplies HTTP and credential storage. It can manage an account
without starting a sync session.

| Entry point | Purpose |
| --- | --- |
| `@synch/sync-client/auth` | Sign-in, session readiness and token storage contracts |
| `@synch/sync-client/billing` | Subscription status |
| `@synch/sync-client/remote` | Remote vaults, key wrapping, sharing and sync access |
| `@synch/sync-client/access` | Sync tokens, authorized requests and vault access errors |
| `@synch/sync-client/http` | HTTP contracts, request errors and network status |
| `@synch/sync-client/platform` | Host timers shared by authentication and sync |

The package root exports the account, billing, remote vault and HTTP APIs.

## Running a sync session

Import `SyncRuntime` from [`@synch/sync-runtime`](../sync-runtime/README.md).
Pass the active vault key callback and spread the result of
[`createSyncAccess`](../sync-transport/README.md) into the runtime options.
Import the helper from `@synch/sync-client/access`. It adapts the host HTTP
client and token callbacks to the runtime's request interface.
The Obsidian plugin supplies its vault and store adapters to the JS client. The native CLI links the Rust runtime directly.

When migrating imports, replace `@synch/sync-client/runtime` with
`@synch/sync-runtime`. Sync protocol types and `isSyncPausedError` also move
to that root. The `core`, `diagnostics`, `store`, `vault` and `testing`
subpaths keep their names under `@synch/sync-runtime`.

Run `pnpm -C packages/sync-client test --run` from the workspace root.
