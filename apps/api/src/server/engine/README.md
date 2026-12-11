# Vault engine

Each vault has one engine. Callers import from `index.ts`. The runtime supplies
SQLite, object storage, scheduling and socket callbacks to `createVaultEngine`.
The factory connects access checks and SQLite to the operations in `operations.ts`.
HTTP, WebSocket and Durable Object RPC callers use
[`modules/sync`](../modules/sync/). Its coordinator API translates request IDs,
message types and single-item RPC responses. Keep those wire details there.

| Directory | Responsibility |
| --- | --- |
| `entries/` | Read pages, commit changes, restore versions and purge deleted history |
| `blobs/` | Stage uploads, track references, account for deleted rows and collect ciphertext |
| `vault/` | Initialize or purge local state, apply limits, pause sync and repair stale uploads |
| `access/` | Refresh sharing decisions and track revocations for this vault |
| `connections/` | Prepare and accept sessions, record connections and build the initial snapshot |
| `maintenance/` | Schedule jobs, drain alarms and aggregate vault health |
| `storage/` | Describe transaction stores and implement them in SQLite |

The account-level [vault module](../modules/vault/) manages account-level vault records,
enrollment and deletion requests. The engine operates on one vault's local
state. Node and Cloudflare own socket acceptance and request serialization.
Both recheck the prepared session synchronously immediately before acceptance.

## Entry changes

`entries/restore.ts` validates each requested version and sends eligible changes
through the same commit path as ordinary sync. `entries/commit.ts` checks object
availability before opening a transaction. Inside it, `apply-mutation.ts` checks
revisions and replay IDs, records history and updates blob references.
A rejected item can coexist with accepted siblings. A thrown persistence error
rolls back the entire batch. Replays return the existing cursor. Only new writes
advance the broadcast cursor. Their GC and health jobs are saved with the entries.
After a successful commit or replay the engine ensures the runtime alarm is armed.
A wake-up failure is retried once. If the alarm stays unavailable, the jobs
remain in SQLite for the next accepted request or coordinator startup. The client
still receives its committed cursor.

## Persistence and cleanup

- `EntryStore` owns current entry reads and writes.
- `EntryVersionStore` owns version reads, conflict-aware insertion, and deletion.
- `BlobStore` owns blob records. Delete operations return the rows actually removed.
- `CoordinatorStateStore` owns cursor, usage, limits, pause state, and GC timestamps.
- `LocalVaultConnectionStore` owns connection records.
- `BlobReferenceStore`, GC queries, and health queries provide cross-table facts and projections.

`CoordinatorUnitOfWork.run()` binds stores to one synchronous SQLite transaction.
Keep object storage I/O outside it. Both runtimes use the same queries and rollback
rules. SQL projections can join or aggregate tables before returning results.

Replacing the last current reference starts blob retirement. Retained history
can still prevent collection. GC filters eligible rows before applying its batch
limit and checks eligibility again when deleting metadata. The SQLite
collectability tests compare this predicate with the blob policy.

GC deletes objects first and removes metadata only for successful deletions.
Repair removes unreferenced stale staging rows first so a commit cannot adopt
ciphertext during deletion. In either case, `blobs/accounting.ts` subtracts only
bytes from rows actually removed, in the same transaction. An aborted upload
keeps its reservation until GC because a retry may already have stored the object.

## Operator sync pause

Managed deployments expose these routes when `ADMIN_TOKEN` is configured. All
require `Authorization: Bearer <ADMIN_TOKEN>`:

- `GET /admin/v1/vaults/:vaultId/sync-state`
- `POST /admin/v1/vaults/:vaultId/sync-pause` with JSON `{ "reason": "excessive requests" }`
- `POST /admin/v1/vaults/:vaultId/sync-resume`

Pause uses the existing `coordinator_state.sync_paused_at` and
`sync_pause_reason` fields, with a `manual: ` reason prefix. No migration is
needed. Repeated pause calls retain the original timestamp and reason and retry
closing sockets; repeated resume calls are safe. Pause/resume return
`{ "syncPause": null | { "pausedAt": number, "reason": string } }`.
A missing coordinator state returns 404. A pre-existing repair pause returns
409 `sync_repair_required` and is neither overwritten nor cleared. Sync repair
does not clear manual pauses.

A pause closes existing sockets with code 1013 and reason `sync paused for vault repair`.
It blocks new sync tokens, socket connections, and blob transfers. The API returns
`503 sync_paused`. Stored data is retained, and transfers already in progress can finish.
An authorized client can explicitly resume a manual pause when requesting a token.
A repair pause requires a successful repair.

Example (variables supplied by the operator):

```sh
curl --fail-with-body -X POST "$API_URL/admin/v1/vaults/$VAULT_ID/sync-pause" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"reason":"excessive requests"}'

curl --fail-with-body -X POST "$API_URL/admin/v1/vaults/$VAULT_ID/sync-resume" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```
