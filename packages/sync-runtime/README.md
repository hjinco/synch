# `@synch/sync-runtime`

Import `SyncRuntime` from `@synch/sync-runtime` to run a sync session.
Each runtime owns one vault's session, selection rules and scheduler.
Feature modules keep planning functions alongside the code that reads
the vault, encrypts transfers and persists changes. The planners take
snapshots as inputs and return decisions. They have no I/O dependencies.

The [planned Rust/WASM port](#planned-rustwasm-port) covers planning and
session execution together.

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

For an [accepted push](src/push/commit/acceptance.ts), the runtime reads a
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

## Planned Rust/WASM port

The plan is to port the TypeScript runtime to Rust. For example, the Rust
runtime could compute a safe cursor and save it through a host store
adapter after applying changes.

The natural WebAssembly boundary is between the host and the combined sync
code. Obsidian and the CLI need to start sessions, report local changes,
observe progress and provide platform access such as vault I/O and credential
storage. Calls such as `beginBatch`, `planPull` and `checkpoint` can stay
inside Rust. The current TypeScript interfaces describe behavior without
fixing the binding API or module layout.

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
  evidence, calls [`planReconcile`](src/local/reconcile/plan.ts) and applies
  the resulting mutations under the original scan snapshot.
- [Pull](src/pull/planning/planner.ts) uses `selectManifest` to resolve
  competing entries before looking up path owners. It passes those owners
  to [`planPull`](src/pull/planning/plan.ts) and reserves conflict paths
  against the live vault.
- [Push](src/push/pipeline.ts) prepares and commits batches.
  [PushOutcomes](src/push/outcomes.ts) tracks retries and accepted
  cursors across batches. [Push planning](src/push/planning/plan.ts) selects
  pending uploads and handles rejection decisions.
- The [scheduler](src/scheduler/loop.ts) owns a [schedule](src/scheduler/schedule.ts)
  per runtime. It reserves work with `beginBatch` and passes each result to
  `advanceBatch`. New notifications wait in the pending queue. A generation
  check prevents late completions from consuming work after a restart.

| Area under `src` | Responsibility |
| --- | --- |
| `runtime` | Wire services, manage lifecycle, forward host events and expose status |
| `scheduler` | Queue and run pull and push work, manage connections and arm retry timers |
| `local` | Scan the vault, reconcile changes and record local events |
| `state` | Coordinate concurrent work, build encrypted mutations and calculate safe checkpoints |
| `push` | Select pending mutations, prepare batches, stage uploads and persist accepted commits |
| `pull` | Decode pages, plan dependent changes, prepare content, apply writes and checkpoint progress |
| `conflict` | Resolve conflicts, merge text, allocate copy paths and write conflict files |
| `recovery` | Resume interrupted writes from durable journal entries |
| `history` | List, preview and restore versions and deleted entries |
| `rules` | Select files, validate paths and apply device settings |
| `content`, `crypto` | Bound memory use, hash content and encrypt sync payloads |
| `remote` | Manage realtime sessions and transfer blobs |
| `store`, `vault` | Define persistence records, storage operations and filesystem contracts |
| `diagnostics` | Collect events and derive progress and user-visible status |

A push acknowledgement can arrive before earlier remote changes are applied.
For example, if the saved cursor is 10 and a push acknowledges only 12,
[`checkpoint`](src/state/checkpoint.ts) returns `{ cursor: 10, needsPull: true }`.
The scheduler requests a pull so change 11 is still visible. See
[cursor checkpointing](../../docs/sync-cursor-checkpointing.md).

When changing file writes, exercise recovery after interruption
and check that concurrent local edits survive. For large transfers, preserve the
[shared content runtime](../../docs/sync-content-processing.md) and its
[memory budget](../../docs/sync-memory-safety.md).

## Testing changes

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
