# Sync content processing

This document describes how the sync client reads file content, computes
SHA-256 hashes, and limits concurrent content work. The design keeps CPU
concurrency and byte-based backpressure separate, while giving one
SyncRuntime a single content runtime shared by push and pull.

## Architecture

~~~mermaid
flowchart TD
    engine[SyncRuntime] --> runtime[SyncContentRuntime]
    runtime --> pool[SHA-256 worker pool]
    runtime --> budget[Rust byte budget]
    engine --> reconcile[Local reconciliation]
    engine --> push[Push preparation]
    engine --> pull[Pull preparation and local merge]
    engine --> recorder[Event recording and version history]
    reconcile --> budget
    reconcile --> pool
    push --> budget
    pull --> budget
    recovery[Journal recovery] --> budget
    push --> pool
    pull --> pool
    recorder --> budget
    recorder --> pool
~~~

Push, pull, journal recovery, local scans and vault events use the same
[Rust reservation queue](../crates/sync-runtime/src/memory/admission.rs).
JavaScript callers can join the queue through Wasm. Dropping a
pending Rust request removes it from the queue and lets the next file proceed.

The runtime is defined in
packages/sync-runtime/src/content/content-runtime.ts. Its default components
are a browser SHA-256 worker pool when Web Workers are available and a direct
WebCrypto implementation otherwise.

## Runtime API

| API | Use | Reservation and ownership |
| --- | --- | --- |
| `hash(bytes)` | Hash bytes that the caller must keep unchanged. | Copies the input before sending it to a worker. It does not create a byte-budget reservation. |
| `hashAndReturnBytes(bytes)` | Hash bytes while continuing with the same byte buffer. | The browser worker may transfer an exact input buffer and return it with the digest. Callers should use the returned bytes and treat the input as consumed. |
| `hashFile(path, size, readBytes)` | Compute only a digest. | Uses a reusable 4 MiB buffer for large desktop files and the supplied whole-file reader elsewhere. |
| `withReservation(size, work)` | Run host work under the shared budget. | Releases the reservation when the callback finishes or throws. |
| `dispose()` | Stop content processing. | Disposes components created by the runtime and rejects queued work. Injected components remain owned by their caller. |

Local scans and single-file hashing share the same Rust reader selection.
Each scan keeps the exact file handle returned by listing or lookup. Event
recording reserves memory before locking paths, then resolves the live file
path on each read so queued renames can follow the file. Pull and recovery use
[`read_for_merge`](../crates/sync-platform/src/content.rs) to charge whole-file
reads against an existing reservation, including growth since the last stat.

## SHA-256 worker pool

The implementation in
packages/sync-runtime/src/content/sha256-worker-pool.ts has these properties:

- The default concurrency is `max(1, min(4, floor(hardwareConcurrency / 2)))`.
  Explicit concurrency values are clamped to the same range.
- Requests are queued and assigned to fixed worker slots with request IDs.
  A slot starts the next queued request after its current request completes.
- The browser worker is created from an inline Blob source, so the plugin does
  not need a separately served worker asset.
- The worker runs `crypto.subtle.digest("SHA-256", buffer)` and returns the
  digest. `hashAndReturnBytes` also transfers the original buffer back to the
  caller.
- If a worker fails, its current request is rejected and the slot is
  replaced. Disposing the pool rejects queued and active requests, terminates
  workers, and revokes the Blob URL.
- Hosts without the Worker/Blob APIs use the direct WebCrypto fallback.

The pool is a CPU/concurrency control. It is deliberately independent from
the byte budget: four small files and four very large files both consume four
hash slots, but their memory impact is different.

### Buffer ownership

`hash(bytes)` is non-destructive and copies the input before transfer.
`hashAndReturnBytes(bytes)` is the ownership-aware path. If the input is an
exact view over its ArrayBuffer, the browser implementation transfers that
ArrayBuffer instead of making another full-file copy. A subarray or partial
view is copied first so unrelated bytes are not transferred.

For portability, callers of `hashAndReturnBytes` should not depend on the
source view remaining usable while the operation is pending. They should use
the returned `HashedBytes.bytes` value.

## File size, storage and working memory

[Content size calculations](../crates/sync-runtime/src/crypto.rs)
keep three byte counts separate. For a 64-byte file with the current v2 envelope,
the portable reader uses the following values.

| Quantity | Example | Consumer |
| --- | ---: | --- |
| Plaintext file length | 64 B | Local file state and transfer progress |
| Stored ciphertext length | 97 B | File limit, blocked upload details and server blob accounting |
| Estimated working memory | 355 B on upload, 291 B on download | Client memory admission |

The native reader has a different memory estimate for the same stored bytes.
An unknown upload length starts with the minimum envelope reservation. Reading
the file supplies the actual sizes. A missing download size stays unknown until
receipt. A known zero-length file still has an authenticated envelope.

## Byte-based backpressure

The [Rust byte budget](../crates/sync-runtime/src/memory.rs) queues each
request with its estimated size. The caller releases the reservation after
the last consumer finishes.

- The default is 512 MiB. Obsidian uses up to 20% of reported RAM on desktop
  and 10% on mobile, capped at 512 MiB and 128 MiB respectively. When RAM is
  unknown the plugin uses the corresponding ceiling.
- A normal request is admitted when the sum of active reservations remains
  within the limit.
- A request larger than the limit is admitted exclusively when no other
  reservation is active. This prevents a single large file from waiting
  forever, while keeping it isolated from other reads.
- Rust releases a reservation when its last owner drops it. Both Rust and
  JavaScript callers can release it explicitly as soon as work finishes.
- The queue admits requests in arrival order. An oversized waiter can
  therefore delay smaller files.
- Each upload binding can retain up to 8 MiB of ciphertext for retries.
  These bytes count against the shared budget. When active work needs space,
  Rust drops the oldest cached entries across bindings until the request fits
  or the caches are empty. A cache insertion never waits for space.

## Operation flows

### Local reconciliation

Up to eight tasks compare local SHA-256 digests with sync state. Desktop
filesystem vaults supply native file access to the runtime. Large reads use
one buffer per task and verify the file's identity after the final read.
Other hosts use whole-file reads.

### Push

[Upload staging](../crates/sync-runtime/src/push/payload.rs)
reserves memory before push starts watching for local state changes. Push
chooses whether it needs a Markdown merge base and passes that decision to
staging. A retry verifies the current file even when the server already has
the ciphertext.

Up to twelve tasks prepare mutations. Each reserves estimated working bytes
before reading and holds the reservation through commit. Desktop encrypts
large files into a single v2 request buffer while hashing. The whole-file
path hashes before encryption. Both require the queued hash to match before
upload. Only Markdown keeps an encrypted merge base after upload. When a
reader is waiting for memory, push commits ready files immediately so their
reservations can be released.

Rust selects the native reader once per upload attempt and keeps it with
the reservation. Both upload and journal recovery call the same
[`Cipher::encrypt_file`](../crates/sync-runtime/src/crypto.rs). Rust prepares
the v2 header, nonce and authenticated data. The
[crypto host](../packages/sync-runtime/src/crypto/web-crypto.ts) hashes each
plaintext chunk and writes ciphertext into one JavaScript buffer. One
authentication tag covers the entire file.

### Pull

Pull, history preview and configuration restore use the same
[verified download](../crates/sync-runtime/src/pull/payload.rs).
Recovery decrypts journal or cached bytes locally and uses the same hash check.
The caller decides whether to retain ciphertext after decryption.

The shared runtime verifies the bytes before installation.

~~~text
download encrypted blob -> decrypt locally -> runtime.hashAndReturnBytes
                         -> verify hash -> write the vault or cache a merge base
~~~

Pull reserves estimated working bytes for each group through application.
It can prepare up to ten independent groups. Downloads still require whole
buffers. The Obsidian recovery journal stores binary ciphertext directly.

## Lifecycle and dependency ownership

SyncRuntime creates one SyncContentRuntime unless a `contentRuntime` is injected. It
passes that instance to local reconciliation, push, pull, event recording,
version history, and vault-config reapplication.

SyncRuntime disposes the content runtime it creates. The caller disposes
an injected content runtime. This keeps tests
and explicitly managed hosts able to supply a deterministic hasher or budget
without creating hidden pools.

If a host injects a runtime, configure native file access on that runtime.
Each host must preserve digest verification before upload and authenticated
decryption before applying remote bytes. See [memory safety](sync-memory-safety.md)
for remaining limits and device verification.

## Tests

The behavior is covered by:

- `packages/sync-runtime/src/content/native-files.test.ts`
- `packages/sync-runtime/src/content/sha256-worker-pool.test.ts`
- `packages/sync-runtime/src/content/bytes-in-flight.test.ts`
- `crates/sync-runtime/src/memory/budget_tests.rs`
- `packages/sync-runtime/src/runtime/__tests__/retry-uploads.test.ts`

Useful verification commands are:

~~~sh
pnpm -C packages/sync-runtime typecheck
pnpm -C packages/sync-runtime test -- --run
pnpm -C apps/obsidian-plugin typecheck
pnpm -C apps/obsidian-plugin test -- --run
~~~

## Related documentation

- [Sync memory safety and large-file handling](sync-memory-safety.md)
- [Sync cursor checkpointing](sync-cursor-checkpointing.md)
