# Sync memory safety and large-file handling

Obsidian reads whole files on desktop and mobile. A large attachment can
exceed the memory budget even when it is the only active transfer.
The v2 transport also requires a complete encrypted body.

Last reviewed on 2026-12-10.

## Incident summary

Synchrun can crash Obsidian during the first sync of a vault containing many
large attachments.

The observed crash is a V8 `FatalProcessOutOfMemory` / `EXC_BREAKPOINT` in an
Electron renderer process. The JavaScript heap can still be small when the
crash occurs, while the process has mapped a very large amount of virtual
address space. This points to a burst of large `ArrayBuffer` allocations and
copies exhausting the V8/Electron address-space budget rather than ordinary
steady heap growth.

At the time of the original investigation, the repository did not contain an
application-owned `Worker` or `postMessage` for blob processing. The
`DedicatedWorker` in the crash stack was therefore likely an Electron,
WebCrypto, or native HTTP implementation detail. Synch still creates the
large buffers that are passed through those layers.

## Current data flow

### Local reconciliation and file events

Scans and local edits reserve the listed file size before reading the file
and hashing it with the SHA-256 worker pool. A scan restarts if the disk
metadata no longer matches the listing. If an event needs more memory, it
releases its path locks and reservation before requesting the larger amount.
A file can still grow during a read. Synch discards unexpected bytes before
hashing, but the host may already have allocated them.

Obsidian exposes whole-file
reads through `readBinary`. Splitting the returned buffer into chunks would
still keep the original allocation alive.

### Push preparation

An oversized upload can skip reading only when its path and queued hash match
the local entry and a fresh stat matches both cached size and modification
time. As with scanning, edits preserving both values can escape this check.
Missing or changed metadata requires hashing before blocking. A changed file
gets new encrypted metadata and can be blocked in the same pass. Both paths
count the v2 envelope overhead. Raising the limit unblocks eligible mutations,
which still verify content before upload.

The client verifies the plaintext hash against the queued mutation before
upload, including when retrying a staged upload. WebCrypto encrypts the
verified bytes with AES-GCM using the v2 envelope format.

The shared budget reserves space for plaintext plus three
envelope-sized buffers. Reservations last through commit. Only Markdown needs
a retained encrypted merge base. These estimates control how much work can
start concurrently. Native allocations and garbage collection affect RSS.

### Pull preparation

Pull keeps metadata pagination separate from payload lifetime. The planner groups
changes by both vault paths and entry ownership, including adoption and superseded
entries. Each group is completely downloaded, authenticated, hashed and prepared
before its paths are modified. Independent groups prepare concurrently (10 by
default), apply in plan order, and release payloads and reservations immediately
after application. A later group failure preserves already completed groups;
the cursor remains at the previous safe metadata checkpoint for retry.

The server's optional `blobSize` field is the encrypted envelope size from its
existing blob record. Known groups reserve an estimate before download: three
times remote envelope bytes, plus eight times existing local file bytes for
potential conflict and text-merge workspace. The latter is conservative even
when a local file ultimately needs no read. Local reads and cached merge bases
charge the same group reservation, growing it without waiting if necessary.
This avoids deadlock from trying to acquire a second reservation while holding
the group's remote buffers. These estimates do not bound WebCrypto, transport,
IndexedDB or text-merge heap overhead.

Reservations use the engine's shared `SyncContentRuntime` budget and survive
through vault writes and store updates. A group whose estimate exceeds the
budget is admitted only when it can run alone. A FIFO admission queue prevents
smaller groups from overtaking it. Metadata pages are still checkpointed in
order, including deferred cross-page path dependencies.

Older servers may omit `blobSize` or return null. Those groups retain count-based
parallel preparation, charging actual remote bytes once their HTTP responses
arrive. Already admitted work may exceed the budget, but new admission stops
until space becomes available; unfinished dependencies within an admitted group
can finish without a second reservation. Advertised sizes must be nonnegative
safe integers and match received envelope sizes. Authentication and plaintext
hash verification remain mandatory.

### Interrupted downloads

The Obsidian recovery journal stores authenticated ciphertext directly as
binary data in IndexedDB. This avoids constructing large temporary strings
during Base64 conversion. The reader accepts previous Base64 records. The CLI
keeps its SQLite JSON representation. A downgrade during an interrupted
download can leave an older plugin unable to read the new local journal.
Finish recovery with the current plugin before downgrading.

Recovery takes the byte budget exclusively before loading each journal because
the stores cannot report its size separately. It reads the payload once and
rechecks the state snapshot under the entry and path locks. If that snapshot
is stale, recovery reloads the intent. A single interrupted write can still
require the complete source, target and on-disk content in memory.

When replacing a large attachment, the client encrypts the previous file
for recovery and checks its hash again before writing. On Obsidian, Synch
compares the size, modification time and creation time before reading and
after hashing. A replacement that preserves all three values can escape
detection. Binary writes also have a gap between the last check and the write
because Obsidian exposes no atomic conditional binary replacement.
It retains the existing conflict checks and only advances the cursor after a
safe application. Text merges may still require complete local bytes.

### Transport boundary

The API already accepts a `ReadableStream` and the R2/local-disk adapters can
stream the server-side body. The Obsidian client boundary currently exposes
`ArrayBuffer` request bodies and `ArrayBuffer` download responses through
`requestUrl`, so the client still materializes complete blobs. The S3 object
storage adapter also currently materializes an entire upload before sending it
to S3; this is a separate server-side memory concern to address when true
streaming is implemented.

## Safety invariants

Every implementation should preserve these invariants:

1. Plaintext file contents must not be persisted in the sync store or an
   unencrypted temporary queue.
2. In-flight memory must be bounded by total bytes, not only by task count.
3. A memory reservation must remain held until the last consumer releases the
   corresponding buffer. Returning from a worker is not sufficient if a result
   array still retains the bytes.
4. File-size limits must be checked before expensive encryption whenever the
   file size is known. The encrypted envelope overhead must be included by a
   shared crypto helper rather than duplicated as a magic number.
5. Hash verification and the existing read/change race handling must remain in
   place.
6. Push commit ordering, pull cursor checkpointing, conflict handling, and
   retry behavior must not change as a side effect of adding backpressure.
7. A future chunked format must use a unique nonce for every chunk. Chunk AAD
   must bind at least the blob id and chunk index, and framing must prevent
   reordering, truncation, or cross-blob substitution.
8. Existing v2 blobs must remain readable during a format migration.

## What remains

The Obsidian plugin caps admission estimates at 128 MiB on mobile and
512 MiB on desktop, with a smaller share on low-memory hosts. One operation
larger than the budget may run alone. Neither ceiling bounds the process RSS.

1. Test bounded reads and staged writes on Android and iOS. Check actual
   resident memory, including the native bridge. A short response alone
   cannot establish that the host avoided reading the entire file.
2. Bound transport memory on both upload and download. Evaluate multipart
   writes and range reads for R2 and S3, with equivalent local storage support.
   Keep one committed object per file. Never publish a partial revision.
3. Before introducing a new envelope, check whether every supported client
   can read it and whether staged recovery remains safe after interruption.
   Continue reading v2 history. Keep old clients from receiving unreadable
   revisions.
4. Measure conflict copies, history preview, large Markdown merges and restart
   recovery separately. These paths may still need complete buffers.

## Historical measurements with the former desktop reader

On 2026-12-04, the Node benchmark compared the changes with `2dcd16fc`
on an Apple M4 running Node 24.13.0. Each cell is the median of three runs.
RSS covers the entire client process, sampled every 20 ms. The four-file
upload was rerun after allowing commits to release memory without waiting
for the batching timer.

| Workload | Previous peak RSS | New peak RSS | Previous time | New time |
| --- | ---: | ---: | ---: | ---: |
| Scan one 100 MB file | 554 MiB | 332 MiB | 67 ms | 38 ms |
| Upload one 100 MB file | 745 MiB | 639 MiB | 175 ms | 196 ms |
| Download one 100 MB file | 1,458 MiB | 877 MiB | 1,779 ms | 213 ms |
| Scan four 100 MB files | 1,240 MiB | 361 MiB | 126 ms | 123 ms |
| Upload four 100 MB files | 1,814 MiB | 1,151 MiB | 390 ms | 514 ms |
| Download four 100 MB files | 1,494 MiB | 986 MiB | 6,786 ms | 693 ms |

Upload timing excludes the initial scan. Lower upload concurrency trades
some local throughput for a smaller peak. The former streaming hash check
used about 4 MiB of additional ArrayBuffers at 10 MB, 100 MB and 1 GB.
With the whole-file reader used by Obsidian, the same Node hash check
needed roughly one file-sized ArrayBuffer. Actual renderer memory can be
higher. Revisit streaming when the vault API supports bounded reads.

## Verification

Use the [memory benchmark suite](../benchmarks/sync/README.md) for repeatable
Node comparisons. It verifies the receiving vault and records scan and transfer
memory separately. The [compatibility tests](../packages/sync-runtime/tests/compatibility/crypto.test.ts)
check that large attachments still produce the original v2 ciphertext.

For release testing, use a disposable vault with synthetic attachments and
a server whose limits allow the encrypted fixtures. Run an initial scan,
upload, fresh download and overwrite. Record idle and peak process memory
and ArrayBuffer usage where available. Repeat with a single 10 MB, 100 MB
and 1 GB attachment, then several large attachments and a small-note vault.
Interrupt a write, restart, and compare every final hash. Repeat with a
concurrent edit and verify that the edit survives. Check desktop, Android and
iOS separately. The Node suite cannot establish a mobile memory ceiling.

For [Android issue #71](https://github.com/hjinco/synch/issues/71), download
one MP3 at a time at 30, 33 and 40 MiB. The reporter saw intermittent exits
at 33 MiB and consistent exits at 40 MiB. Repeat each size on both affected
devices if available. After an interrupted download, restart Obsidian and
verify that sync completes and the file hash matches.

See also [content processing](sync-content-processing.md).
