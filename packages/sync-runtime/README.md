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

- Each auto-sync loop lazily creates one [Rust schedule](../../crates/sync-runtime/src/scheduler.rs).
  It tracks connection state, session generation, pending and active work,
  priority entries and separate retry counters for sync and reconnection.
  Stopping clears queued work. Restarting advances the generation so stale
  completions cannot consume new work. Disposal waits for session tasks and
  frees the Wasm handle.
- [Vault path rules](../../crates/sync-runtime/src/rules) decide which files
  to sync, which remote changes to accept, and when to prefer remote config.
  Rust also checks portable names, identifies conflict copies and selects
  text merge candidates. The TypeScript adapter reads host settings, copies
  snapshots, sorts folders with the host locale and checks rule versions.
  Keep tombstone eligibility separate from local file selection.
- [Local change planning](../../crates/sync-runtime/src/local.rs) decides
  whether to ignore an edit, refresh file stats, queue a mutation or forget
  a local entry. It shares hash cache checks with push and merge-base rules
  with reconciliation.
- [Conflict preparation](../../crates/sync-runtime/src/conflict.rs) decides
  when to accept a delete, verify disk bytes or try a three-way merge. Rust
  reads the three byte buffers as strict UTF-8 and preserves byte order marks.
  An absent result means the host should consult the conflict policy. An empty
  buffer is a successful merge. The host encrypts the recovery journal.
- [Reconciliation](../../crates/sync-runtime/src/reconcile.rs) follows displaced
  path owners when restoring excluded entries. The host resolves aliases on
  disk and sends file metadata in batches. One Rust scan selects files to
  hash and matches renames across batches. The host reads the requested files,
  encrypts mutations and checks the snapshot before writing. Vault keys and
  file bytes stay out of Wasm.
- [Pull planning](../../crates/sync-runtime/src/pull/manifest.rs) selects path
  owners, rejects replayed revisions and defers dependent changes. The host
  checks live paths and reserves conflict copies. Rust groups writes by
  shared paths and entry IDs, keeping lock targets separate from files
  that need snapshots or removal. The same snapshot determines whether to
  reuse, adopt or download content and whether to cache a merge base.
- Each direction has a [transfer lane](../../crates/sync-runtime/src/transfer.rs).
  Rust measures throughput only while requests are waiting, adjusts the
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
  paths, hashes, reuse and replacement bases. The
  [commit code](../../crates/sync-runtime/src/push/commit.rs) validates the
  entire response, matches reordered results and selects repairs. A receipt
  keeps acknowledgements pending until the local transaction succeeds.
  Only contiguous acknowledgements advance the stored cursor.
- Each [pull](../../crates/sync-runtime/src/pull_run.rs) tracks seen revisions,
  buffered pages and the first deferred sequence. The host can prefetch one
  page while applying a window. It saves the proposed cursor only after
  the window succeeds and joins the prefetch before freeing the handle.
- [Journal recovery](../../crates/sync-runtime/src/recovery.rs) uses one
  handle per replay attempt. Rust checks revisions, pending edits, renames
  and disk hashes. TypeScript holds the locks, authenticates staged content,
  checks partial writes byte for byte and performs conditional vault writes.
  The recovery handle receives only metadata.

The CLI and Obsidian bundle the [generated bindings](src/wasm/bindings.js),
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

[Upload staging](src/content-storage/stage.ts) holds the memory reservation
through commit. The batch releases it together with any retained merge base.
[Downloads](src/content-storage/read.ts) verify content before returning a
merge base or recovery journal ciphertext. The caller chooses when to persist it.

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
host adapters. [Runtime operations](src/runtime/operations.ts) sequence
scans, recovery and transfers for the scheduler and version history.

- [Reconcile](src/local/reconcile/reconcile.ts) collects file and store
  evidence, drives [`ReconcileRun`](../../crates/sync-runtime-wasm/src/reconcile.rs) and applies
  the resulting mutations under the original scan snapshot.
- [Pull](src/pull/manifest/targets.ts) creates one `PullManifest` per window
  attempt. It supplies store revisions and live path owners, then resolves
  destinations in order so earlier conflict copies can reserve a path.
  [Application groups](src/pull/application/groups.ts) map Rust decisions
  back to the watched store snapshot.
- [Push](../../crates/sync-runtime/src/push/service.rs) runs the workers and
  commits each batch. The [runtime adapter](src/runtime/push-io.ts) supplies
  vault, crypto, network and store operations.
- The [scheduler](src/scheduler/loop.ts) owns a [schedule handle](src/scheduler/schedule.ts)
  per runtime. It reserves work with `beginBatch` and passes each result to
  `advanceBatch`. New notifications wait in the pending queue. A generation
  check prevents late completions from consuming work after a restart.

| Area under `src` | Responsibility |
| --- | --- |
| `runtime` | Wire services, manage lifecycle, forward host events and expose status |
| `scheduler` | Queue and run pull and push work, manage connections and arm retry timers |
| `local` | Scan the vault, reconcile changes and record local events |
| `state` | Coordinate concurrent work and build encrypted mutations |
| `push` | Execute Rust push requests, hold upload resources and persist acknowledged changes |
| `pull` | Decode pages, plan dependent changes, prepare content, apply writes and checkpoint progress |
| `conflict` | Define conflict events, reserve copy paths and write conflict files |
| `recovery` | Resume interrupted writes from durable journal entries |
| `history` | List, preview and restore versions and deleted entries |
| `rules` | Select files, validate paths and apply device settings |
| `content`, `crypto` | Bound memory use, hash content and encrypt sync payloads |
| `remote` | Manage realtime sessions and transfer blobs |
| `store`, `vault` | Define persistence records, storage operations and filesystem contracts |
| `diagnostics` | Collect events and derive progress and user-visible status |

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
