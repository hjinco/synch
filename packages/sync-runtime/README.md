# Rust sync runtime

The Obsidian plugin and TypeScript CLI call [SyncRuntime](src/runtime.ts).
Each call crosses the [Wasm adapter](../../crates/sync-runtime-wasm/src/application.rs)
into the same [Rust operations](../../crates/sync-runtime/src/application.rs)
available to native hosts. Rust combines overlapping requests, schedules scans
and transfers, and invalidates queued work when a vault session ends.

Use `syncOnce` for a single bidirectional sync. Its optional callback reports the
scan before transfers start. Check `complete` on the result before reporting success.
Use `pullOnce` to download without scanning or uploading local changes.

For a foreground watcher, `startWatching` registers file events and forces an
initial transfer. Startup errors propagate to the caller. Use `requestReconcile`
when a filesystem event requires a fresh scan. Stop the event source and await
`stopWatching` before releasing the vault. The plugin registers events when
Obsidian is ready and uses `startAutoSync` for realtime or periodic sync.

When saving device file rules, call the callback passed to `updateDeviceFileRules`
as soon as readers can see the new selection. Rust invalidates the previous
scan and defers automatic transfers while it reconciles the latest selection.

## JavaScript host

The [engine factory](src/engine.ts) owns the lifetime of the content runtime it creates.
The [host adapter](src/host/index.ts) supplies JavaScript callbacks to Wasm.
The [Rust engine](../../crates/sync-runtime) owns transfer scheduling, recovery and sync decisions.
The [native CLI design](../../docs/native-sync-cli.md) maps its ports to OS adapters.

Import the [public entry points](package.json) from applications.

| Entry point | Purpose |
| --- | --- |
| `@synch/sync-runtime` | Run one-shot, watched or scheduled sync and access history and presence. |
| `/content` | Read and hash content, manage memory budgets and use workers. |
| `/vault` | Implement vault access, write files safely and claim conflict paths. |
| `/store` | Implement transactions and convert persisted entry and blob records. |
| `/rules` | Normalize settings and check path selection. |
| `/diagnostics` | Collect and format sync diagnostics. |

The [transport adapters](src/transport) connect sockets and transfer encrypted blobs.
[Rust](../../crates/sync-runtime/src/transport.rs) defines request paths, socket defaults
and blob error messages. The host attaches credentials locally.
The [crypto host](src/crypto) supplies Web Crypto operations. The generated runtime lives in [src/wasm](src/wasm) and the test cipher in
[tests/wasm](tests/wasm). Their declarations reference internal TypeScript paths.
When moving those types, update the annotations in
[sync-runtime-wasm](../../crates/sync-runtime-wasm) and run `pnpm build:wasm`.
Run `pnpm -C packages/sync-testkit test` to check module boundaries and import cycles.

Put sync scenarios in the [native device tests](../../crates/sync-runtime/src/test_support/sync/roundtrip).
Use two devices when the outcome depends on what reached the server. Drive
timers explicitly and check persisted edits and cursors after interruption.

Use [Wasm tests](tests/wasm) for behavior that crosses the JavaScript boundary,
including callback order, exception identity, timers, typed arrays and numeric
limits. Keep adapter tests in [host](tests/host) and generated API and format
checks in [compatibility](tests/compatibility). Shared vectors live in [fixtures](tests/fixtures).
The `/testing` export supplies the low-level engine, in-memory stores and vaults for tests and benchmarks.
Use `/testing/integration` for Vitest contracts and scripted sessions, and
`/testing/crypto` for encryption fixtures.

## Reproduce interrupted sync

Run the native suite from the repository root with `cargo test --locked -p sync-runtime`.
The [multi-device simulation](../../crates/sync-runtime/src/test_support/sync/roundtrip/simulation.rs)
runs eight seeds by default. Each seed chooses two to five devices, edits, reconnect
order and interruption points. A failure prints the seed and operation history.

```sh
# Exercise a larger range of schedules.
SYNCH_TEST_SEEDS=512 cargo test --locked -p sync-runtime seeded_conflicts

# Replay one schedule and print each operation.
SYNCH_TEST_SEED=15 SYNCH_TEST_SEEDS=1 cargo test --locked -p sync-runtime seeded_conflicts -- --nocapture
```

Use `Device::restart()` to reset the engine while keeping the host alive.
Use `crash_and_reopen()` to build a fresh device from persisted files, records,
ciphertext, settings and cursors. The remote survives both operations.

To interrupt a specific write, call `crash_at(point, occurrence, work)`.
Occurrences start at one. The helper copies committed data while the future is
suspended, before cancellation can run cleanup. See the
[recovery tests](../../crates/sync-runtime/src/test_support/sync/roundtrip/persistence.rs)
and [available interruption points](../../crates/sync-runtime/src/test_support/faults.rs).
Use `device.faults().fail(point, occurrence)` to exercise ordinary error handling.

The native harness models process loss in memory. The
[store contract](tests/support/contracts/reopen.ts) also closes and reopens the CLI
SQLite store and the plugin Dexie store after a partial write. Both tests use
an in-memory vault. Neither simulates OS power loss.

## Runtime lifecycle

[VaultPlatform](src/host/vault.ts) supplies file access, blob transfers,
journal storage and notifications once per runtime. The [Wasm adapter](../../crates/sync-runtime-wasm/src/platform.rs)
uses typed views of that same object to assemble scans, uploads, downloads,
recovery, history and configuration operations in Rust. Each scan owns its
file listing and each watcher event owns its reader. Keys and tokens are
resolved when an operation needs them.

Rust selects the attached store and active socket for each operation. It
reads entry tables, deferred files and cursors directly from that store.
Runtimes attached to the same JavaScript store object share entry and path
locks. The Wasm adapter uses a WeakMap to identify each object. Rust keeps a
weak reference to its coordinator so outstanding operations retain their
locks across detachment without keeping idle queues alive. Separate store
objects have independent queues even if their vault IDs match. The same
coordinator serializes initial vault bindings in call order, independently
of file operations.

Detaching and reattaching the same store changes its generation. Rust checks
the generation during preparation, before sending mutations and before
applying downloaded files. It also checks the store generation when opening
a connection and before and after history requests. Each [history operation](../../crates/sync-runtime/src/history.rs)
keeps the generation it started with across pages, preview downloads and
restore acknowledgements. A late restore reply cannot trigger a pull in the
replacement vault. The server may already have applied the restore in the
original vault.

The Rust history service builds requests and interprets replies for both
native tests and Wasm. A transport failure propagates to the caller. An
unreadable restore acknowledgement can follow a successful write, so the
service requests a pull without resubmitting the restore.

Scans and file events use the same Rust code to prepare entry writes. A scan
captures the store and rule versions before opening the listing. If either
changes, Rust drains active reads, stops starting new hashes and checks again
before each batch. File events keep the versions from queue admission through
the final write, including time spent reading files and encrypting metadata.
A fresh scan picks up edits that were still on disk when work stopped.

Rust applies the same live file and folder rules during scans, uploads,
downloads and recovery. When two spellings could name the same folder,
the host resolves the path on disk. Rust checks the current rules again
after that lookup. Before each HTTP attempt, including retries, the host
calls back into Rust to verify the store and rule generation.

Rust uses Unicode 16 NFC followed by locale-independent lowercase to find
possible aliases. Scans, pending deletes, excluded folders and the Obsidian
adapter use the same key. Keep the original spelling for storage and confirm
identity through the host. A matching key alone cannot authorize a rename.
After updating Unicode data, rebuild Wasm and run
`node scripts/check-path-alias-keys.mjs` from the repository root with a
Unicode 16 Node build to compare against the previous JavaScript behavior.

[Session resources](../../crates/sync-runtime/src/operations/execution.rs)
share the upload retry cache and journal replay across operations.
Scheduled pulls and recovery of individual entries use the same admission
checks. Rust checks the store attachment and file rules before applying a
batch, changing a journal, updating selection markers or advancing the
cursor. Dependent moves stay together once a batch starts. If the store or
rules change, the next sync can resume unfinished journal entries. The Wasm
adapter also checks the same operation before retrying network requests.
Merge preparation, installation and replay use the same Rust journal type.

Rust manages cancellation separately for auto sync, history and pull-only
sessions. Stopping all sessions cancels queued history requests. Disposal
also closes transfer admission and cancels pull-only work. Rust waits for
active transfers and queued operations before releasing the host. The
Wasm adapter passes an AbortSignal to the
WebSocket client so it can interrupt a pending handshake.

The [Rust runtime](../../crates/sync-runtime/src/application/runtime.rs) owns the session,
queues and attached store. It schedules work, resolves conflicts, recovers
interrupted writes and decides when to advance the
[sync cursor](../../docs/sync-cursor-checkpointing.md).

The scheduler and history operations call the Rust realtime session directly.
Rust creates the session, performs the handshake and routes incoming events.
JavaScript forwards WebSocket events through callbacks that hold weak references
to the Rust session. Rust tracks each timer registration and ignores callbacks from canceled or
replaced timers. The host schedules a timeout or interval and returns a
cancellation function.
Closing a session detaches listeners and rejects pending requests. The
scheduler ignores events from replaced connections. Isolated history and
pull sessions report failures only to their own operation.
Tests script the peer at the frame boundary and use the same session code.

The Rust scheduler decides when to stop, reconnect and notify the app.
The Wasm adapter preserves the original JavaScript error for callbacks.
If a quota callback restarts sync, the old run cannot stop the new one.

Before admitting uploads, Rust checks that the store returned one deferred
file result per requested ID. A count mismatch leaves that batch pending.

TypeScript supplies vault access, storage, cryptography, networking and UI
callbacks. Each Rust runtime shares its transfer queues across push, pull,
history previews and vault configuration. Uploads and downloads have independent
limits that adapt to completed requests. TypeScript sends authenticated HTTP
requests, checks status and response buffers, and builds host errors. Rust
handles duplicate uploads, quota failures, retries and transfer diagnostics.

Rust also owns entry queries and write plans. The host reads its indexes and
calls the Rust write decision synchronously inside the database transaction.
The runtime checks that the same store stayed attached while reading a vault
ID, entry ID, path or pending status. Detaching and reconnecting the same store
invalidates outstanding reads. A failed host read keeps its original error.
Obsidian can recount progress from records without opening another transaction.
Rust reads and writes recovery journals through the attached store. The
[reader](src/store/journal.ts) separates binary ciphertext from metadata
and decodes older Base64 records before Rust inspects the intent.

The [Rust runtime](../../crates/sync-runtime/src/application/activity.rs) reports
the first active push or pull. When it finishes, the next transfer takes over
with its latest counts. Once local and remote work finish, Rust requests vault
counts. Switching stores retires outstanding reports and count requests, even
when the same store is reattached. Wasm reads the counts and forwards updates
to the application.

Stop the host event source before calling `dispose()`. The runtime cancels queued
transfers, waits for admitted work, closes the attached store and releases the
content runtime it owns. Repeated calls share the same promise. The CLI uses
`dispose({ drain: true })` to wait for queued local writes before shutdown and
releases the vault lock last. Use `drain()` to wait while keeping a session open.
To keep a store open, detach it after work settles and before disposal.

## Data across Wasm

Keep vault keys and large file buffers in JavaScript. Rust passes
`Uint8Array` handles between host operations and copies only the bytes it
needs to inspect, such as text for a merge. Batch metadata and account for
copies in the [memory budget](../../docs/sync-memory-safety.md).
The host supplies Web Crypto and a vault key handle. Rust opens the cipher
once per operation and shares it with that operation's workers. A scan retry
refreshes the file listing while keeping the same cipher. Pull writes and
disk checks share the prepared downloads in Rust.
Both platforms use the same encrypted wire format and local recovery rules.

Rust checks file selection after reading an upload and again before sending
the commit. A reply belongs to the store attachment that sent it. Rust checks
that attachment when the reply arrives and before each local transaction
attempt. Reattaching even the same store leaves the mutation pending for retry.
If only the rules changed, Rust records revisions the server already accepted
and rebases newer edits before stopping the old push.

Push acknowledgements and configuration restores use the same Rust transaction
interface. Rust resolves the selected encrypted blobs in input order before
the host applies any writes. A missing selected blob aborts the batch. Skipped
slots can be empty. Wasm passes the selected buffers directly to the callback.

Each Rust runtime keeps its upload retry cache across reconnects and releases
it on disposal, even when several runtimes share a content runtime. Cached
ciphertext stays in JavaScript through a `Uint8Array` handle. To share a budget, pass the
same `createBytesInFlightBudget()` result to each content runtime and dispose
it after all borrowers finish. By default Rust creates a private budget for each
runtime. For shared content, the JS object identifies the budget and signals
cancellation. Rust keeps only weak references in the lookup table. The last
runtime, read or reservation to finish releases the budget.

## Native CLI

The [native adapter guide](../../docs/native-sync-cli.md) covers the shared
session, transfer driver and one-shot command. The current CLI and Obsidian
plugin both use Wasm. Native tests run the Rust engine with a scripted peer.

## Tests

Test sync decisions, ordering and recovery in Rust. The shared
[in-memory store](../../crates/sync-runtime/src/store/fixture.rs) applies the
same transaction plans as the platform stores. Use controlled futures to
exercise concurrent edits and interrupted writes.

For multi-device tests, use [pair()](../../crates/sync-runtime/src/test_support/sync/roundtrip.rs)
or [three()](../../crates/sync-runtime/src/test_support/sync/roundtrip/convergence.rs).
The three-device fixture limits each page to one entry and reverses batch replies.
Run `cargo test -p sync-runtime --lib seeded_offline -- --nocapture` to replay the
fixed seeds and print each edit and sync in order.
Each device has its own Rust runtime, files, store and recovery journals.
Uploads, downloads and journal replay share the same byte budget on a device.
Use `run_ready` when releasing a reservation wakes another task during a poll.
The devices share an in-memory server that receives encrypted blobs and metadata.
Call `edit` to scan a saved file or `notify` to deliver a watcher event. Call
`restart` to replace the runtime while retaining the device's files and store.

| Behavior | Rust examples |
| --- | --- |
| Edits during downloads, journal writes and scans | [Concurrent edits](../../crates/sync-runtime/src/concurrent_edits.rs) |
| Three-device convergence, seeded offline edits, reconnect order and repeated sync | [Convergence](../../crates/sync-runtime/src/test_support/sync/roundtrip/convergence.rs) |
| Watcher and scan metadata, file stats and deletions | [Scan round trips](../../crates/sync-runtime/src/test_support/sync/roundtrip/scan.rs) |
| Interrupted merges, staged copy cleanup, partial UTF-8 writes and edits after replay | [Recovery across devices](../../crates/sync-runtime/src/test_support/sync/roundtrip/merge.rs) |
| Memory pressure, retry cache eviction and journal admission | [Shared byte budget](../../crates/sync-runtime/src/test_support/sync/roundtrip/memory.rs) |
| Paged downloads, store and rule changes during replay, authenticated replays and historical deletes | [Replication](../../crates/sync-runtime/src/test_support/sync/roundtrip/replication.rs) |
| Reordered batch replies, interrupted uploads and file size limits | [Push queue](../../crates/sync-runtime/src/test_support/sync/roundtrip/drain.rs) |
| Missing blobs, partial batch acceptance and edits during retries | [Push retries](../../crates/sync-runtime/src/test_support/sync/roundtrip/retry.rs) |
| One-shot sync, overlapping scans, periodic timers, rule changes and disposal | [Native application tests](../../crates/sync-runtime/src/test_support/sync/roundtrip/live/application.rs) and [Wasm integration tests](tests/wasm/runtime.test.ts) |
| Queued history, remote detach, late sockets and shutdown during transfers | [Session admission](../../crates/sync-runtime/src/test_support/sync/roundtrip/live/admission.rs) |
| File events during scans, flushes and remote writes | [Watcher ordering](../../crates/sync-runtime/src/test_support/sync/roundtrip/watcher.rs) |
| Timer replacement, cancellation and reentrant callbacks | [Scheduler timers](../../crates/sync-runtime/src/scheduler/timers.rs) |
| Connection setup, polling, interrupted uploads and stale deletes waiting for a rename or restore | [Scheduler sessions](../../crates/sync-runtime/src/test_support/sync/roundtrip/live/sessions.rs) |
| Presence, storage subscriptions and policy notifications | [Connection tests](../../crates/sync-runtime/src/scheduler/connection/tests.rs) |
| Case-only renames, folder spelling after restart, reused paths and deferred deletions | [Stored path spellings](../../crates/sync-runtime/src/test_support/sync/roundtrip/aliases.rs) |
| Version restores, unsynced edits and stale trash entries | [History across devices](../../crates/sync-runtime/src/test_support/sync/roundtrip/history.rs) |
| History authentication, pagination and preview formats | [History service](../../crates/sync-runtime/src/history/tests.rs) and [encrypted versions](../../crates/sync-runtime/src/history/tests/encrypted.rs) |
| Settings restored after a canceled deletion, a rule change or a restart | [Config recovery](../../crates/sync-runtime/src/test_support/sync/roundtrip/config.rs) |
| Changes to file rules during a transfer | [File selection](../../crates/sync-runtime/src/test_support/sync/roundtrip/selection.rs) |
| Binary attachments, rename and delete ordering | [Watcher events](../../crates/sync-runtime/src/test_support/sync/roundtrip/watcher.rs) |
| Conflict names and concurrent writes to the same path | [Scripted pull pages](../../crates/sync-runtime/src/test_support/sync/paths.rs) |

In Rust, advance timers and call `finish_connection` explicitly to control when
work resumes after connection setup. Test JavaScript timer and callback ordering
in TypeScript.

Keep TypeScript coverage for Wasm values, JavaScript errors, callbacks and
platform I/O. These suites load the same Wasm module as the applications.
Drive uploads and downloads through the Rust scheduler. Check the vault,
persisted cursor and callbacks. Reuse the runtime across reconnects to
exercise upload retries with the same staged blobs.
When a scenario crosses both layers, put the full sequence and failure cases
in Rust. Keep a focused host test for the value or callback that crosses Wasm.
For example, Rust checks that a quota rejection preserves every pending edit
through restart. TypeScript checks that an HTTP 413 with the quota code reaches
the app as `storage_quota_exceeded`.

The [store contract](tests/support/contracts/store.ts) runs against both the
in-memory adapter and the [Obsidian Dexie adapter](../../apps/obsidian-plugin/src/adapters/dexie-store.test.ts).
Keep those transaction checks shared. The [crypto vectors](tests/fixtures/README.md)
exercise both native Rust and Web Crypto. Rust covers malformed envelopes and
the host suite checks interoperability with the archived bytes.

Run `cargo test -p sync-runtime --locked` for the shared behavior, including
the integration tests under `crates/sync-runtime/tests`. The [end-to-end suite](../../tests/sync-e2e/README.md)
exercises the server protocol against Node and Cloudflare.

## Build and verify

Install `wasm-bindgen-cli` 0.2.130. Run these commands from the repository root
and commit both generated JS modules and their declarations with Rust changes.
`bindings.js` ships with the apps. Only tests import `crypto-fixtures.js` through
`@synch/sync-runtime/testing/crypto`. Both modules use the same Rust envelope code.
This lets contributors run the TypeScript tests without installing Rust.
CI checks that both application bundles contain the current Wasm module.

```sh
cargo test --workspace --locked
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
pnpm -C tests/sync-e2e test:e2e
```
