# `@synch/sync-runtime`

Import `SyncRuntime` from `@synch/sync-runtime` to run a sync session.
Each runtime owns one vault's session, selection rules and scheduler.
Feature modules keep planning functions alongside the code that reads
the vault, encrypts transfers and persists changes. The planners take
snapshots as inputs and return decisions. They have no I/O dependencies.

The [Rust and Wasm migration](#rust-and-wasm-migration) keeps the TypeScript
host API stable as planning and session execution move to Rust.

## Host integration

Import settings, file selection rules and path helpers from
[`@synch/sync-runtime/rules`](src/rules.ts).

The runtime does not depend on Obsidian, Dexie, Node.js filesystem APIs,
or an operating-system credential store. A host application supplies the
following capabilities through the exported ports.

- `authorizedRequests` for authenticated blob transfers and `WebSocketFactory` for realtime sessions.
- `SyncStore` for durable local sync state.
- `SyncVaultAdapter` for scanning and safely changing vault files.
- `SyncVaultConfigSource` and `SyncChangeSource` for config listing and
  local change watching.
- Authentication tokens and the in-memory remote vault key.

A [change source](src/runtime/change-source.ts) reports each file event through
`handleLocalChange`. Supply a lazy reader so the runtime can reserve memory
and lock the path before reading. The runtime serializes events with scans
and restores, records mutations and schedules uploads. It records a rename
before recovery so the original entry keeps its identity.

For an [accepted push](../../crates/sync-runtime/src/push/acceptance.rs), the runtime reads a
batch of entry snapshots and re-encrypts newer pending edits against the
accepted revision. The store checks every snapshot in one transaction.
If any entry changed, the store returns false without writing anything.
The runtime then reads fresh snapshots and prepares the batch again.
The store adapter needs no vault key for this operation.

The host supplies a `SyncAccess` implementation with `getApiBaseUrl`,
`getSyncToken` and `authorizedRequests`. The CLI and plugin use
[`createSyncAccess`](../sync-transport/README.md) with their token managers.
A custom request adapter must call `beforeRequest` before each attempt,
including retries, so a changed file selection can cancel a queued transfer.
The host owns credential persistence.

The Obsidian host keeps its Dexie, `requestUrl`, vault event, SecretStorage,
and UI adapters under `apps/obsidian-plugin`.

The headless CLI keeps process locking and credential persistence
in its Node host layer. It must acquire an exclusive lock for a vault before
opening its sync store or starting file watching, and it must not persist the
remote vault key through this package. The reserved `.synch` path is excluded
from synchronization and is suitable for non-secret, vault-local CLI state.
Credentials should live outside the vault or in an encrypted host-managed
store.

## Rust and Wasm migration

[The Rust runtime](../../crates/sync-runtime) owns the schedule for each
vault session and makes sync decisions from snapshots.
[The Wasm bindings](../../crates/sync-runtime-wasm) expose these operations
to TypeScript. The host runs asynchronous work, manages timers and sockets,
and checks that snapshots still apply before committing changes.

- [Memory admission](../../crates/sync-runtime/src/memory.rs) orders reservations
  and limits concurrent bytes. Rust grows reservations, reclaims idle buffers
  while callers are waiting and selects streaming for large native files.
  JavaScript owns the buffers and wakes admitted callers. The [retry cache](../../crates/sync-runtime/src/push/retry_cache.rs)
  chooses which encrypted uploads to retain within that budget.
- [Activity tracking](../../crates/sync-runtime/src/diagnostics/activity.rs)
  selects the visible progress report when operations overlap.
- [Vault connection](../../crates/sync-runtime/src/store/connection.rs) checks
  the remote ID before reusing a local store. The host serializes first opens
  on the same store instance.
- Each auto-sync loop lazily creates one [Rust schedule](../../crates/sync-runtime/src/scheduler.rs).
  It tracks connection state, session generation, pending and active work,
  priority entries and separate retry counters for sync and reconnection.
  Stopping clears queued work. Restarting advances the generation so stale
  completions cannot consume new work. Disposal waits for session tasks and
  frees the Wasm handle. The host only classifies its error types. The
  [error policy](../../crates/sync-runtime/src/scheduler/errors.rs) decides
  which errors stop sync, which reach the user and which are expected.
- [Vault path rules](../../crates/sync-runtime/src/rules) decide which files
  to sync, which remote changes to accept, and when to prefer remote config.
  Rust also checks portable names, names and identifies conflict copies and
  selects text merge candidates. The TypeScript adapter reads host settings, copies
  snapshots, sorts folders with the host locale and checks rule versions.
  The Wasm binding converts conflict copy timestamps to host local time and
  calls the host to check whether each candidate is taken.
  The [Rust scan](../../crates/sync-runtime/src/reconcile/selection.rs) reuses
  alias lookups for one scan attempt. [Pull](../../crates/sync-runtime/src/pull/selection.rs)
  can skip a deferred-file scan for the same store and rule version. An
  exclusion based on a live storage lookup invalidates that cache because
  a folder rename can change the result without changing the rules.
  Keep tombstone eligibility separate from local file selection.
- [Local event handling](../../crates/sync-runtime/src/local/events.rs) decides
  whether to ignore an edit, refresh file stats, queue a mutation or forget
  a local entry. It shares hash cache checks with push and merge-base rules
  with reconciliation.
- [Conflict preparation](../../crates/sync-runtime/src/conflict.rs) decides
  when to accept a delete, verify disk bytes or try a three-way merge. Rust
  reads the three byte buffers as strict UTF-8 and preserves byte order marks.
  An absent result means the host should consult the conflict policy. An empty
  buffer is a successful merge. The host encrypts the recovery journal.
- [Envelope formats](../../crates/sync-runtime/src/crypto.rs) derive one key
  per format, bind ciphertext with authenticated data and validate envelopes.
  Hosts implement the [platform primitives](../../crates/sync-platform/src/lib.rs):
  WebCrypto [in TypeScript](src/crypto/web-crypto.ts) and RustCrypto in
  [sync-native](../../crates/sync-native/src/crypto.rs). The vault key and
  blob bytes stay in JavaScript. Only metadata enters Wasm. Pull, push,
  local changes and history seal and open metadata in Rust. Their ports
  return a `share()` of the host's cipher instead of encrypting in
  TypeScript. Desktop file uploads stream through Node AES-GCM using the
  framing that Rust returns.
- [The store model](../../crates/sync-runtime/src/store.rs) owns the
  persisted entry record and every entry operation. A store extends
  [EntryStore](src/persistence/entry-store.ts) and supplies two primitives
  over its tables and indexes. `readEntries` answers lookups by ID, visible
  path, mutation ID, queue order or blocked reason. `transactEntries` reads
  the requested records and blob hashes, calls the Rust decision
  synchronously and applies its writes in the same transaction. IndexedDB
  commits at the next unrelated await, so the decision cannot await. Blob
  bytes stay in JavaScript. Rust selects which supplied blobs to write.
  Pull, push, local events, scans, history, vault config restores, the
  state coordinator and journal recovery call these primitives from Rust
  directly. Their ports pass the store as `tables` instead of forwarding
  row methods.
- [Pull content](../../crates/sync-runtime/src/pull/payload.rs) belongs to
  each window slot. Rust downloads, decrypts and verifies remote blobs,
  adopts matching local files, caches merge bases, prepares three-way merges
  with their recovery intents and keeps conflict copy sources. The host
  supplies memory reservations, hashing, vault reads, blob transfer and the
  blob cache through the [content host](src/host/downloads.ts). Pull writes
  journal, install and commit downloads and merges through the recovery host
  with the bytes Rust holds.
- [Reconciliation](../../crates/sync-runtime/src/reconcile/service.rs) follows displaced
  path owners when restoring excluded entries. The host resolves aliases on
  disk and sends file metadata in batches. One Rust scan selects files to
  hash and matches renames across batches. The host reads the requested files
  and checks the snapshot before writing. Rust encrypts the mutations. Vault keys and
  file bytes stay out of Wasm.
- [Pull planning](../../crates/sync-runtime/src/pull/manifest.rs) selects path
  owners, rejects replayed revisions and defers dependent changes. The host
  checks live paths. Rust names and reserves conflict copies. Rust groups writes by
  shared paths and entry IDs, keeping lock targets separate from files
  that need snapshots or removal. The same snapshot determines whether to
  reuse, adopt or download content and whether to cache a merge base.
- Each direction has a [transfer lane](../../crates/sync-runtime/src/transfer.rs).
  Rust classifies HTTP results, counts duplicate uploads as zero transferred
  bytes and distinguishes quota failures from file size limits. It measures
  throughput only while requests are waiting, adjusts the
  concurrency limit and tells the host how many requests to start. The
  [host scheduler](src/remote/transfer/transfer-scheduler.ts) keeps FIFO order,
  forwards request errors and drains active callbacks before freeing the lanes.
- The [push driver](../../crates/sync-runtime/src/push/driver.rs) requests
  priority or regular entries, schedules workers, selects commit batches and
  decides when to reconcile, probe for more work and save the cursor.
  Its [queue](../../crates/sync-runtime/src/push/queue.rs) holds each entry
  through local apply. Ready uploads can pass a slow upload while retaining
  their relative selection order. A pending pull stops admission.
- [Upload preparation](../../crates/sync-runtime/src/push/prepare.rs) checks
  paths, hashes, reuse and replacement bases.
  [Upload payloads](../../crates/sync-runtime/src/push/payload.rs) size the
  memory reservation, choose a whole read or a streamed hash and seal, verify
  the bytes they encrypt and reuse ciphertext a failed commit retained. The
  [upload host](src/host/uploads.ts) reads, hashes, uploads and keeps the
  retry cache. The
  [commit code](../../crates/sync-runtime/src/push/commit.rs) validates the
  entire response, matches reordered results and selects repairs. A receipt
  keeps acknowledgements pending until the local transaction succeeds.
  Only contiguous acknowledgements advance the stored cursor.
- The [pull service](../../crates/sync-runtime/src/pull/service.rs) prefetches
  one page, tracks seen revisions and saves the cursor after each successful
  window, stopping before the first deferred change.
- [Journal recovery](../../crates/sync-runtime/src/recovery.rs) uses one
  handle per replay attempt. Rust checks revisions, pending edits, renames
  and disk hashes, locks the entry and its paths in the coordinator,
  authenticates staged content, checks partial writes byte for byte, saves
  recovery copies and commits merges. The [recovery host](src/host/journal.ts)
  supplies vault reads and conditional writes, hashing, the journal table
  and the exclusive memory reservation. Journal ciphertext stays in
  JavaScript buffers.

The CLI and Obsidian bundle the [generated bindings](src/bindings.js),
including the module bytes. The first call initializes Wasm locally.
Normal TypeScript builds and tests use these checked-in files without Rust.

To change the Rust implementation, install rustup. The workspace pins the
compiler and Wasm target. From the repository root, run:

```sh
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo test --workspace --locked
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
```

Commit both generated binding files with the Rust changes. CI rebuilds them
and checks for differences. The runtime tests exercise the bundled module.

Structured calls currently exchange JSON. The host validates returned
decisions and resolves indices against the original snapshot. Frequent
scheduler checks such as whether an upload should yield call the Wasm
handle directly. The queue stays in Rust across asynchronous operations.

A host socket implements [SyncSocket](src/remote/realtime/protocol.ts).
It carries one connection. The runtime handles request IDs, heartbeat,
reconnection, and subscription recovery.

Each upload holds its memory reservation through commit. The batch releases
it together with any retained merge base. Vault config restores and version
previews [download blobs](../../crates/sync-runtime/src/blob.rs) through the
same decryption and hash check. During a [config restore](../../crates/sync-runtime/src/operations/config.rs),
Rust holds the path lock and suppresses local events through the file write
and store commit. If another writer creates a missing file first, the restore
skips the entry. The store saves the entry and its encrypted merge base in
one transaction.

Check the port against the [shared test vectors](fixtures/README.md),
the [planning tests](src/__tests__/planning.test.ts) and the
[runtime and host tests](#testing-changes). In particular, verify that a
restart preserves pending edits, recovers interrupted writes and resumes
from the last safe cursor.

## Public entry points

TypeScript hosts import from the package exports below.

| Entry point | Purpose |
| --- | --- |
| `@synch/sync-runtime` | SyncRuntime, change/config source ports, progress and history result types |
| `@synch/sync-runtime/rules` | File selection, conflict settings and vault path helpers |
| `@synch/sync-runtime/core` | Content runtime, crypto, conflict copy paths and presence types |
| `@synch/sync-runtime/store` | Durable sync store contracts and row types |
| `@synch/sync-runtime/store/entry-record` | Shared persistence records and transitions for store adapters |
| `@synch/sync-runtime/vault` | Vault filesystem ports and safe write helpers |
| `@synch/sync-runtime/diagnostics` | Diagnostic events, in-memory collection and formatting |
| `@synch/sync-runtime/testing` | In-memory store and vault adapters for host tests |
| `@synch/sync-runtime/testing/contracts` | Shared store behavior tests for host adapters |
| `@synch/sync-runtime/testing/engine` | Individual sync services and protocol types for integration tests |
| `@synch/sync-runtime/testing/scenarios` | Encrypted remote pages, local changes and pull scenarios |

The package root exports the session API and host-facing sync protocol types.

Call `await runtime.dispose()` to stop the session and wait for pending work.
The host retains ownership of a supplied `SyncContentRuntime`. The runtime
disposes the content runtime it creates itself.

## Following a sync

Start at [SyncRuntime](src/runtime/sync-runtime.ts). The
[composition code](src/runtime/composition.ts) connects the services to
host adapters. [Runtime operations](../../crates/sync-runtime/src/operations.rs) sequence
scans, recovery and transfers for the scheduler and version history. The
scheduler passes the same host to each operation. Uploads and downloads
share file events and derive their TypeScript types from the host functions.

- The [scan adapter](src/host/local.ts) supplies file handles and store
  access. The [Rust scan](../../crates/sync-runtime/src/reconcile/service.rs)
  applies updates under the original scan snapshot.
- [Pull](../../crates/sync-runtime/src/pull/service.rs) plans and applies
  remote changes. The [pull adapter](src/host/downloads.ts) supplies vault,
  crypto, network and store access, including [file writes](src/host/files.ts).
- [Push](../../crates/sync-runtime/src/push/service.rs) runs the workers and
  commits each batch. The [runtime adapter](src/host/uploads.ts) supplies
  vault, crypto, network and store operations.
- The [scheduler](../../crates/sync-runtime/src/scheduler/runner.rs) runs
  queued work and asks the host to arm timers. A generation check prevents
  late completions from consuming work after a restart.

| Area under `src` | Responsibility |
| --- | --- |
| `runtime` | Wire services, manage lifecycle, forward host events and expose status |
| `scheduler` | Supply connections, timers and cancellation to the Rust scheduler |
| `host` | Supply file access, store handles, crypto and network operations to Rust. The [loader](src/wasm.ts) initializes the generated module |
| `state` | Coordinate concurrent work and supply ports for [Rust mutations](../../crates/sync-runtime/src/mutation.rs) |
| `conflict` | Define conflict events, reserve copy paths and write conflict files |
| `rules` | Pass device settings and paths to Rust and detect rule changes |
| `content`, `crypto` | Bound memory use, hash content and supply crypto primitives to Rust envelopes |
| `remote` | Manage realtime sessions and transfer blobs |
| `store`, `vault` | Define persistence records, storage operations and filesystem contracts |
| `diagnostics` | Collect events and derive progress and user-visible status. [Rust formats](../../crates/sync-runtime/src/diagnostics.rs) records and redacts error messages |

A push acknowledgement can arrive before earlier remote changes are applied.
For example, if the saved cursor is 10 and a push acknowledges only 12,
the [Rust checkpoint](../../crates/sync-runtime/src/checkpoint.rs) stays at 10.
The scheduler requests a pull so change 11 is still visible. See
[cursor checkpointing](../../docs/sync-cursor-checkpointing.md).

When changing file writes, exercise recovery after interruption
and check that concurrent local edits survive. For large transfers, preserve the
[shared content runtime](../../docs/sync-content-processing.md) and its
[memory budget](../../docs/sync-memory-safety.md).

## Testing changes

Keep policy tests with the implementation as each feature moves to Rust.
Run `cargo test -p sync-runtime --lib rules:: --locked` for the
[rule unit tests](../../crates/sync-runtime/src/rules/tests).
The [TypeScript tests](src/rules/host.test.ts) exercise the public API with
host settings, locale sorting, UTF-16 paths and results from the bundled Wasm.

- Reuse the [JSON planning examples](fixtures/decisions.json) when checking
  another implementation against TypeScript.
- Put small decision tests beside the implementation. Use explicit inputs for
  time, connection state and pending work.
- Group multi-step cases in the feature's `__tests__` directory. Use
  [test-support](src/test-support) for shared fixtures, clocks and simulated
  remote sessions. Keep helpers local when only one feature needs them.
- Run the same [store contract](src/test-support/contracts/store.ts) against
  the in-memory, Dexie and SQLite implementations. Cover host-specific file
  behavior in the host tests.
- [Architecture tests](../sync-testkit/src/architecture.test.ts) check import cycles, policy
  dependencies, runtime wiring and host access to package exports.

Run the package and host tests from the workspace root.

```sh
pnpm -C packages/sync-client test --run
pnpm -C packages/sync-runtime test --run
pnpm -C packages/sync-transport test --run
pnpm -C packages/sync-testkit test
pnpm -C apps/obsidian-plugin test --run
pnpm -C apps/cli test --run
```

The [encrypted session scenarios](../../tests/sync-e2e/scenarios/sync.test.ts)
select a runtime factory for each device. Add implementation pairs there to
check interoperability against the same Node and Cloudflare servers. Run
them with `pnpm -C tests/sync-e2e test:e2e`.

For performance measurements, see [the sync benchmark guide](../../benchmarks/sync/README.md).
