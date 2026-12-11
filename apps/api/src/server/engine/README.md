# Vault engine

Each vault has one engine. Node and Cloudflare use the public entrypoint in
`index.ts`. [The sync module](../modules/sync/) translates HTTP, WebSocket and
RPC requests into engine operations. The account-level [vault module](../modules/vault/)
manages enrollment and deletion requests.

## Dependencies

The arrows show source dependencies, including port types. The runtime supplies
the object store, sockets, alarm and token verifier. The engine factory wires
these and the SQLite adapters to the application operations.

```mermaid
flowchart TD
  Runtime["Node / Cloudflare"] --> Root["createVaultEngine"]
  Root --> Assembly["createOperations"]
  Root --> Access["Access service"]
  Root --> Adapters["SQLite stores and system runtime"]
  Assembly --> UseCases["Commit, restore, stage, collect, repair, connect, maintain"]
  UseCases --> Domain["domain/ · replication, blobs, access, vault-health"]
  Access --> Domain
  UseCases --> Ports["application/ports/"]
  Access --> Ports
  Adapters --> Ports
  Ports --> Domain
  Adapters --> Domain
```

| Directory | Responsibility |
| --- | --- |
| [domain/replication](domain/replication/) | Replays, revision conflicts, accepted entries, history captures, restore eligibility and page cursors |
| [domain/blobs](domain/blobs/) | Staging, quotas, reference pins and collection eligibility |
| [domain/access](domain/access/) | Revocation reconciliation, sharing denials and socket replacement |
| [domain/vault-health](domain/vault-health/) | Stored pause reasons, repair outcomes, health thresholds and maintenance deadlines |
| [application](application/) | Read facts, execute decisions, own transactions and sequence asynchronous work |
| [application/ports](application/ports/) | Contracts for storage, transactions, sockets, token verification, jobs, timers, time, IDs and logging |
| [adapters](adapters/) | SQLite queries and transactions, durable scheduling and platform primitives |

Domain functions receive values, including observation times. The application
reads the clock at the event it timestamps. Restore selects unexpired history
before object preflight. Commit samples its time after preflight and checks the
pause inside the transaction. Both runtimes recheck the prepared session and its
expiry synchronously immediately before native socket acceptance.

## Entry changes

[Commit](application/entries/commit.ts) checks ciphertext availability before
opening the transaction. For each mutation it reads the current row inside the
transaction, so earlier writes in the same batch are visible. The
[replication decision](domain/replication/entry-policy.ts) returns a rejection,
the existing acknowledgment for a replay, or the next entry and its history
capture. Only the executor allocates a version ID and writes the transition.
[Restore](application/entries/restore.ts) sends eligible changes through the
same commit path.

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

Each vault engine serializes operations on overlapping blob IDs. A commit holds
its blob IDs from object preflight through the SQLite transaction. GC holds them
from the eligibility check through object deletion and accounting, and rechecks
candidates if it waited for another operation. Staging, explicit deletion, and
repair use the same locks. Operations on disjoint IDs can proceed concurrently.

GC deletes objects first and removes metadata only for successful deletions.
The alarm reads the next GC deadline when it updates the durable job, so a stage
or commit arriving during cleanup keeps its deadline.
Repair removes unreferenced stale staging rows first so a commit cannot adopt
ciphertext during deletion. In either case, [blob accounting](application/blobs/accounting.ts) subtracts only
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
