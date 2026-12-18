# Client transfer batching

**Proposal · 2026-12-18** · [Synch v3](sync-v3.md) follow-up in
[Phase 3 of the runtime plan](sync-runtime.md#phase-3-tune-from-measurements).

Start with individual requests. When enabling batching in the plugin and
CLI, negotiate uploads and downloads independently. Read `blockPutBatch`
and `blockGetBatch` from `hello_ack` on each connection. Fall back to
individual requests for missing, unknown or unusable capabilities.

## Small block PUT batches

### Client limits

Apply the lower of the [advertised limits](../apps/api/src/server/engine/domain/blobs/v3-objects.ts)
and the proposed local ceilings. Include framing in the local byte budget.

| Client | Maximum items | Maximum request body including framing |
| --- | ---: | ---: |
| Desktop and CLI | 32 | 1 MiB |
| Mobile | 16 | 256 KiB |

### Eligibility

Group two or more independent new block roots from the same vault, user
and local vault, including authenticated empty files. Send reused roots,
manifest transfers and oversized items through [individual PUTs](sync-v3.md#upload-by-root-kind).

Encode `PUT /transfers/batch` with the [SBT2 format](../apps/api/src/server/modules/sync/v3/block-batch.ts).
Use the exact ciphertext, checksum and IDs from each journaled plan so
an item can be retried independently. Exclude paths, plaintext hashes,
keys and revision metadata.

### Scheduling

Follow the runtime's [byte accounting](sync-runtime.md#byte-accounting)
and [backpressure rules](sync-runtime.md#scheduling-and-backpressure).
Reserve assembly and dispatch space before filling a batch. Flush early
or use a single PUT if the next item cannot fit.

In the [v3 push queue](../crates/sync-runtime/src/application/blocks/queue/push.rs),
separate encryption completion from upload completion. Journal each plan
and transfer ID before enqueueing its ciphertext. Release the preparation
permit while keeping the entry owned and its bytes charged. A batch can
then contain more items than there are workers. Apply the
[existing 100-entry ownership limit](../crates/sync-runtime/src/push/queue.rs)
to v3 batching. Queued and in-flight entries both count as unfinished
work. Neither state permits commit or ends the drain.

Send a lone edit or priority note immediately. During a backlog, collect
ready items in admission order. Flush on the first count or byte limit,
memory pressure, end of work or 5 ms from the first queued item. Allow
the timer to run even with no worker completion. Use one ordinary PUT for
a singleton. Never wait for a slower file or the WebSocket commit timer.

Start with one batch in flight per vault per client. The 5 ms timer
limits collection time only. If the slot is busy, keep at most one batch ready,
pause further batch preparation and dispatch as soon as the slot opens.
Priority edits can still use individual PUTs. Before dispatch, remove
superseded or cancelled entries and recheck the remaining plans. Skip an
empty batch. After dispatch, cancelling one item must preserve the other
transfers. Resolve that item's status and close it if unpublished.

### Response and recovery

Match [results](../apps/api/src/server/engine/application/transfers/block-batch.ts)
by transfer and mutation ID. Preserve the [push queue's quota boundary](../crates/sync-runtime/src/push/run.rs)
on `quota_exceeded` and allow earlier sealed items to commit.

| Item status | Client action |
| --- | --- |
| `sealed` | Persist the proof. Revalidate the source and edit before commit. |
| `receipt` | Replay the original commit for the recorded result. No new reservation. |
| `rejected` | Apply the supplied single-transfer error code to that item. |
| `pending` | Query by transfer ID for unresolved or incomplete storage I/O. |
| `not_attempted` | Keep the item queued. Respect any quota stop before retrying. |

Only a confirmed seal makes an item eligible for `commit_mutations`.
Keep the existing ordered commit and contiguous checkpoint rules. HTTP
success alone never publishes a revision. Retain sealed work beyond a
commit boundary in the journal. Resolve an ambiguous commit via receipts
or revision reconciliation before resending any file data.

On `batch_too_large`, shrink the batch or use single PUTs. Disable batching
for the connection if unsupported. Recheck each plan before any automatic
[authentication retry](../packages/sync-transport/src/access/request-client.ts).
Treat a response cut short by revocation as uncertain.

On timeout, disconnect, restart or malformed results, query uncertain
transfers by their original IDs. Reject duplicate or unexpected result
IDs or mismatched mutation IDs. Preserve known seals. Follow the
[single-PUT recovery rules](sync-v3.md#upload-retry-and-commit).
Resend only confirmed missing bodies with identical ciphertext and IDs.
If the server confirms that a transfer
was never created and the journal shows no commit attempt, send that item
as a single PUT. Never blindly retry the whole batch.

A truncated SBT2 request may have staged earlier items. Reconcile their
status even if the request failed before the last body was sent.

### Small PUT request model

With the 32-byte block overhead, a 2 KiB note uses 2,080 ciphertext
bytes and a 108-byte descriptor. A full 32-item request occupies 70,022
bytes. For 1,000 independent new notes with full batches except the last,
the initial limits give these client PUT counts. Exclude retries, commit
messages and all HTTP headers.

| Plaintext per file | Individual | Desktop and CLI | Mobile |
| --- | ---: | ---: | ---: |
| 2 KiB | 1,000 | 32 | 63 |
| 32 KiB | 1,000 | 33 | 143 |
| 64 KiB | 1,000 | 67 | 334 |

All cases still write 1,000 storage objects. The 2 KiB desktop case adds
108,192 bytes of binary framing. Early flushes increase request counts.
Measure time to first committed note, p95 edit latency, total drain time,
batch occupancy, peak memory, coordinator calls and storage PUTs with
batching enabled and disabled. Include slow storage, mixed attachments,
high network latency and a single priority edit during initial sync.
Tune the proposed caps and flush interval on real devices before release.

### Implementation checks

- Test the shared client with and without `blockPutBatch` on Cloudflare
  and self-hosted servers. Repeat after reconnect with changed limits
  and an unknown capability version. Confirm that individual PUTs work
  with an older v3 server and an older v3 client.
- Check Rust and Wasm output against the [server framing tests](../apps/api/src/server/modules/sync/v3/block-batch.test.ts).
  Exercise exact item and body limits and a truncated final body.
- Fill the batch queue with fewer workers than the item limit. Force
  timer, memory and end-of-work flushes. Stall a storage write until the
  deadline. Verify bounded queues, priority bypass and recovery of both
  pending and unstarted items. Test singleton latency, mobile fallback,
  a disabled route, token renewal and a mid-request policy change.
- Lose the response after a subset of writes. Restart and reconcile by
  ID. Mix a sealed item, a pending write, a checksum failure and a quota
  stop. Verify one charge per object, no duplicate seals, ordered commits,
  no checkpoint gaps and preservation of a newer local edit. Retry an item
  via the single route and reject a changed fingerprint in either direction.

## Download batching

Measure small direct `whole` and `block` reads against [individual GETs](sync-v3.md#download-by-root-kind)
before enabling `POST /roots/batch`. Keep manifest reads on their device lease.

Decode the [SGB1 response](../apps/api/src/server/modules/sync/v3/download-batch.ts)
under the [same budget](sync-runtime.md#byte-accounting). Match each record
by request index even when results arrive out of order. Reject duplicate or out-of-range indexes
and authenticate complete objects against their requested revisions before
installation. Retry incomplete items with fresh authorization. Test mixed
successes and errors, cancellation and truncation inside a record.
