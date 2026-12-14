# API modules

Each module owns a feature. Start at its `index.ts` to see what other modules,
composition code and deployment targets use. Inside the module, import the
defining file directly. The browser also uses `auth/pages/data.ts` for page data.
Only the Managed deployment loads `billing/managed.ts` and its Polar integration.

| Module | Responsibility |
| --- | --- |
| `auth` | Better Auth, sessions, sign-up policies, OIDC and sign-in pages |
| `billing` | Checkout, plan changes, portal sessions and provider records |
| `subscription` | Derive plan limits and propagate them to an organization's vaults |
| `vault` | Account-level vault records, key wrappers, deletion and retention |
| `sharing` | Organization membership, invitations, enrollment and access refresh |
| `sync` | Token issuance, blob transfers, HTTP, WebSocket and coordinator messages |
| `plugin-version` | Minimum sync versions for the plugin and CLI, and the legacy plugin HTTP check |
| `redirect` | Device flow redirects to a local client |

[Composition](../composition/) connects the account database, services and
runtime adapters. The [engine](../engine/) operates on one vault's
local state. Keep protocol fields and response mapping in `sync`.

## Following a change

- **Plan changes.** Billing persists provider updates. Subscription selects the
  policy and applies organization overrides. Its refresh job attempts every
  active vault and reports failures so the queue can retry.
- **Sharing.** Organization membership permits key setup. Sync also requires
  active enrollment. The server handles encrypted envelopes. Clients retain
  plaintext keys. Keep conditional writes and refresh scheduling in the same
  database batch. Finish only the refresh revision that was processed.
- **Deletion.** The vault module coordinates the account record, purge queue
  and retention notices. The engine purges local state. Keep retries and
  failed queue submissions covered when changing this path.

## Adding tests

Place focused tests beside the operation. Give each operation just the methods
it calls. A small object checked by TypeScript usually suffices for a queue or
external provider. Use a feature directory when several files change together.

| Question | Example |
| --- | --- |
| What happens at a deadline or for a particular role? | Pass values directly to [invitation policy](sharing/invitations/policy.test.ts) or [member policy](sharing/organizations/policy.test.ts). |
| What happens if a dependency fails? | Supply a failing queue in [vault deletion](vault/delete-vault.test.ts). |
| Do writes stay consistent? | Use the [migrated SQLite fixture](../../../test/helpers/account-db.ts) as in [sharing](sharing/sharing.test.ts). |
| Does the deployed request path still work? | Run the [Cloudflare integration](../../../test/integration/) and [Node end-to-end](../../../test/self-host/) suites. |

The [architecture tests](../../../test/unit/architecture.test.ts) check module
imports, policy dependencies, engine boundaries and deployment isolation.
