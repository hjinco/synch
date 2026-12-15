# Optional sync transfer batching

**Proposal · 2026-12-14** · Follow-up to [Synch v3](sync-v3.md).

The first v3 release uses individual HTTP requests. A later server can
advertise batching in `hello_ack` independently for uploads and downloads.
Clients use the supported capabilities automatically and refresh them on
reconnect. Either side can continue using individual requests without
changing the sync protocol minimums or migrating stored data.

Batching reduces client HTTP requests. Every file keeps its own ciphertext,
transfer, storage key and commit result. WebSocket `commit_mutations` and
manifest membership declarations retain their existing limits and retry
rules. All HTTP paths below are relative to `/v1/vaults/{vaultId}`.

## Small block PUT batches

### Capability and limits

Include `blockPutBatch` in `hello_ack` when the server enables the route.
These are the proposed version 1 limits.

```json
{
  "blockPutBatch": {
    "version": 1,
    "maxItems": 32,
    "maxItemCipherBytes": 65568,
    "maxBodyBytes": 1048576
  }
}
```

Apply the lower of the advertised and local ceilings. If the capability
is absent, unknown or unusable, send [individual v3 PUTs](sync-v3.md#upload-by-root-kind).

| Client | Maximum items | Maximum request body including framing |
| --- | ---: | ---: |
| Desktop and CLI | 32 | 1 MiB |
| Mobile | 16 | 256 KiB |

### Eligibility

Use `PUT /transfers/batch` for two or more independent **new block
roots** from one vault, user and local vault. Register the literal route
before the transfer ID route. A block of 32 to 65,568 ciphertext bytes
qualifies, including an authenticated empty file. Keep reused roots,
manifest uploads, pages, child blocks and larger files on their existing
paths. A small file is eligible regardless of extension. Batching never
changes partitioning, encryption or the content reference.

### Scheduling

Charge queued ciphertext, framing, retries, transport copies and the Wasm
bridge against the [shared memory budget](sync-v3.md#4-working-memory).
Reserve assembly space up front. Flush early or use a single PUT if the
next item cannot fit. Keep enough space for the outgoing request.

In the shared [Rust push queue](../crates/sync-runtime/src/push/queue.rs),
separate encryption completion from upload completion. Journal each plan
and transfer ID before enqueueing its ciphertext. Release the preparation
slot while keeping the entry owned and its bytes charged. This lets
[12 workers](../crates/sync-runtime/src/push/run.rs) fill a 32-item batch.
Count queued and in-flight entries as unfinished work within the existing
100-entry ownership limit. Neither state permits commit or ends the drain.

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

### Wire format

Send `application/octet-stream` with no compression.
Use unsigned big-endian integers and UUIDs in canonical 16-byte order.

```text
header         ASCII "SBT1" | count:u16
descriptors    count × 108 bytes in request order
               transferId:16 | mutationId:16 | entryId:16 | rootId:16
               baseRevision:u64 | rootCipherBytes:u32 | cipherSHA256:32
bodies         concatenated encrypted block envelopes in descriptor order
```

Use the exact single-PUT envelope and SHA-256 over those bytes. Imply
`rootKind=block`, absent `memberKind`, `expectedMembers=0` and
`reuseRoot=false`. Compute the same per-transfer request fingerprint as
for the single PUT. Batch order and framing never enter that fingerprint.
Exclude paths, plaintext hashes, keys and revision metadata. The batch
needs no persistent ID, receipt or database table.

### Admission and quota

Authenticate the request and check policy. Reserve bounded
server memory before reading the body. Enforce the cap while reading even
without Content-Length. Validate the magic, negotiated count and item
length bounds before reserving any object. Require exact length
`6 + 108 × count + sum(rootCipherBytes)`, revisions in `[0, 2^53 − 1]`
and unique IDs within each UUID column. Reject invalid framing, duplicate
IDs, truncation or trailing bytes as a whole.
Validate each ciphertext checksum before its own reservation. A bad
checksum rejects only that item.

Process reservations in request order using the
[v3 publication rules](../apps/api/src/server/engine/application/entries/commit-v3.ts). Check current
access and policy per item, including after waits. Use independent
transactions and bounded storage concurrency. Reserve each item as a
write slot opens. Start with at most four object writes per request.
Leave capacity for coordinator calls under
[Workers connection limits](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
Never hold a transaction or all item locks across storage I/O. Apply the
same generation, checksum, confirmation and seal rules as for single PUTs.
One new object still costs one storage PUT. A slow write can delay the
entire response. Bound the wait by the request deadline. Report unresolved
writes as `pending` and unstarted items as `not_attempted` while retaining
protection for [outstanding writes](sync-v3.md#unresolved-put-recovery).

Apply [quota pressure handling](../apps/api/src/server/engine/application/blobs/pressure.ts)
per item. The batch envelope holds no admission slot while waiting.

Small block PUT batches reserve each root separately. Charge each new
reservation for its ciphertext length. Framing and descriptors consume
no vault quota.

On the first definitive quota failure, report `rejected` with
`quota_exceeded`, stop admitting later items and mark them `not_attempted`.
Finish already admitted work. This preserves the
[push driver's quota boundary](../crates/sync-runtime/src/push/run.rs) and allows earlier
sealed items to commit. Other file-specific errors leave siblings eligible.

### Response and recovery

Return HTTP 200 with a JSON `results` array
containing one object per descriptor. Include `transferId`, `mutationId`,
`status` and the applicable `code`. Match by ID regardless of completion
order. Include `expiresAt` for active transfers.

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

Before admission, use `400 invalid_batch`, `413 batch_too_large` or
`404 batch_unsupported` with zero side effects. On a size rejection shrink
the batch or use single PUTs. On explicit unsupported capability disable
batching for this connection. Reserve request-level 401 for authentication
failure before any item starts, since the [plugin transport](../packages/sync-transport/src/access/request-client.ts)
can resend on 401. Recheck each plan before any automatic resend. If
access changes after admission, stop new work and settle in-flight writes
under the usual transfer rules. Omit details the caller can no longer read.
Treat a response cut short by revocation as uncertain.

On timeout, disconnect, restart or malformed results, query uncertain
transfers by their original IDs. Reject duplicate or unexpected result
IDs or mismatched mutation IDs. Preserve known seals. Follow the
[single-PUT recovery rules](sync-v3.md#upload-retry-and-commit).
Resend only confirmed missing bodies with identical ciphertext and IDs.
If the server confirms that a transfer
was never created and the journal shows no commit attempt, send that item
as a single PUT. Never blindly retry the whole batch.

### Encoding vector

Use two descriptors. Assign their eight UUIDs in wire order from
`00000000-0000-4000-8000-000000000001` through
`00000000-0000-4000-8000-000000000008`. Set base revisions to 0 and 1.
Use 32 bytes of `00` and 33 bytes of `01` as synthetic bodies and include
their raw SHA-256 digests. These placeholders exercise framing only.
The request starts with `53 42 54 31 00 02`, occupies 287 bytes and has
the following SHA-256.

```text
9206c0d5799af4faf9323b8601bcab43d4eaf4cd2703f25bb7fc7eecb3c479ee
```

### Small PUT request model

With the draft 32-byte block overhead, a 2 KiB note uses 2,080 ciphertext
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
- Run the batch vector on Rust, Wasm, Cloudflare and Node. Check exact
  body and item limits, fragmented input, early EOF, duplicate IDs,
  trailing bytes and a corrupt item. Require zero reservations for an
  invalid frame and independent results for an invalid item checksum.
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
- Remove the committed transfer and retry its PUT through both routes.
  Require `receipt` for identical input. Reject a changed checksum, transfer
  ID or plan, and a PUT for a metadata-only receipt. Verify commit replay
  still checks the mutation hash after transfer and history cleanup.

## Download batching

A separate download capability could combine small direct `whole` and
`block` reads. Keep [individual GETs](sync-v3.md#download-by-root-kind)
as the default until measurements justify the additional complexity.
A server supporting upload batches alone makes no promise about downloads.

Before proposing a wire format, measure the cost of individual downloads
and define response size limits, streaming, cancellation and partial
failures. Preserve exact revision authorization and the
[server-managed lease](sync-v3.md#direct-read-leases) for each object.
Retry interrupted items with fresh authorization. Manifest reads keep
their device lease across requests.
