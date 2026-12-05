# `@synch/sync-client`

Import `SyncRuntime` from `@synch/sync-client/runtime` to run a sync session.
Each runtime uses one [SyncEngine](../sync-engine/README.md) per vault.
The engine plans local changes, pull dependencies and uploads, tracks
scheduled work and calculates safe checkpoints. The runtime executes those
plans through the host adapters, manages encryption and recovers interrupted
writes from the store.

Import domain types from `@synch/sync-engine` and host settings helpers from
`@synch/sync-engine/rules`.

The client does not depend on Obsidian, Dexie, Node.js filesystem APIs,
or an operating-system credential store. A host application supplies those
capabilities through the exported ports:

- `HttpClient` and `WebSocketFactory` for network access.
- `SyncStore` for durable local sync state.
- `SyncVaultAdapter` for scanning and safely changing vault files.
- `SyncVaultConfigSource` and `SyncChangeSource` for config listing and
  local change watching.
- Authentication tokens and the in-memory remote vault key.
- Credential persistence for auth session tokens and vault key bytes
  (session managers live here; persistence stays in the host).

The Obsidian host keeps its Dexie, `requestUrl`, vault event, SecretStorage,
and UI adapters under `apps/obsidian-plugin`.

The headless CLI keeps process locking and credential persistence
in its Node host layer. It must acquire an exclusive lock for a vault before
opening its sync store or starting file watching, and it must not persist the
remote vault key through this package. The reserved `.synch` path is excluded
from synchronization and is suitable for non-secret, vault-local CLI state;
credentials should live outside the vault or in an encrypted host-managed
store.

## Public entry points

Host applications import from the package exports below. Only the explicitly
exported entry-record helpers expose a file under `src/sync`.

| Entry point | Purpose |
| --- | --- |
| `@synch/sync-client/runtime` | SyncRuntime, change/config source ports, progress and history result types |
| `@synch/sync-client/core` | Content runtime, crypto, conflict copy paths and presence types |
| `@synch/sync-client/store` | Durable sync store contracts and row types |
| `@synch/sync-client/store/entry-record` | Shared persistence records and transitions for store adapters |
| `@synch/sync-client/vault` | Vault filesystem ports and safe write helpers |
| `@synch/sync-client/remote` | Remote vault management, sync access tokens and host-facing protocol types |
| `@synch/sync-client/auth` | Authentication client, session manager and token storage port |
| `@synch/sync-client/billing` | Billing status client |
| `@synch/sync-client/http` | HTTP port and network status helpers |
| `@synch/sync-client/diagnostics` | Diagnostic events, in-memory collection and formatting |
| `@synch/sync-client/testing` | In-memory store and vault adapters for host tests |
| `@synch/sync-client/testing/contracts` | Shared store behavior tests for host adapters |
| `@synch/sync-client/testing/engine` | Individual sync services and protocol types for integration tests |
| `@synch/sync-client/testing/scenarios` | Encrypted remote pages, local changes and pull scenarios |

The package root re-exports the application entry points. Adapter persistence
helpers and test utilities remain separate opt-in imports.

`SyncRuntime` defaults to `SyncEngine`. To select another implementation,
pass an instance implementing `SyncEngineContract` as `deps.engine`.
Call `await runtime.dispose()` to stop
the session, wait for pending work and release the engine, including an injected
one. The host retains ownership of a supplied `SyncContentRuntime`. The runtime
disposes the content runtime it creates itself.

## Following a sync

Start at [SyncRuntime](src/sync/runtime/sync-runtime.ts). The
[composition code](src/sync/runtime/composition.ts) connects the services to
host adapters. [Runtime operations](src/sync/runtime/operations.ts) sequence
scans, recovery and transfers for the scheduler and version history. When
constructing standalone services, supply the same engine to all services for
a vault and dispose it after they finish.

- [Reconcile](src/sync/local/reconcile/reconcile.ts) collects file and store
  evidence, calls `planReconcile` and applies the resulting mutations under
  the original scan snapshot.
- [Pull](src/sync/pull/planning/planner.ts) uses `selectManifest` to resolve
  competing entries before looking up path owners. It calls `planPull` with
  those owners and reserves conflict paths against the live vault.
- [Push](src/sync/push/pipeline.ts) prepares and commits batches.
  [PushOutcomes](src/sync/push/outcomes.ts) tracks retries and accepted
  cursors across batches. The engine computes the safe checkpoint.
- The [scheduler](src/sync/scheduler/loop.ts) asks `beginBatch` for the first
  action and passes each result to `advanceBatch`. Socket and timer lifetimes
  stay in the client.

| Area under `src/sync` | Responsibility |
| --- | --- |
| `runtime` | Wire services, manage lifecycle, forward host events and expose status |
| `scheduler` | Run the work selected by the engine, manage connections and arm retry timers |
| `local` | Scan the vault, reconcile changes and record local events |
| `state` | Coordinate concurrent work and build encrypted mutations |
| `push` | Select pending mutations, prepare batches, stage uploads and persist accepted commits |
| `pull` | Decode pages, plan dependent changes, prepare content, apply writes and checkpoint progress |
| `conflict` | Allocate copy paths, write conflict files and define conflict events |
| `recovery` | Resume interrupted writes from durable journal entries |
| `history` | List, preview and restore versions and deleted entries |
| `rules`, `content`, `crypto` | Detect selection changes, bound memory use, hash content and encrypt sync payloads |
| `remote` | Obtain sync access, manage realtime sessions and transfer blobs |
| `store`, `vault` | Define persistence records, storage operations and filesystem contracts |
| `diagnostics` | Collect events and derive progress and user-visible status |

Account and vault setup live alongside `sync`. The `auth`, `remote-vault` and
`sharing` managers coordinate host persistence and API calls. Session readiness,
vault input validation and recipient matching can be tested independently.
`billing` and `http` provide the billing client and shared transport contracts.

A push acknowledgement can arrive before earlier remote changes are applied.
Keep the [pull checkpoint](../../docs/sync-cursor-checkpointing.md) at the last
gap-free cursor. When changing file writes, exercise recovery after interruption
and check that concurrent local edits survive. For large transfers, preserve the
[shared content runtime](../../docs/sync-content-processing.md) and its
[memory budget](../../docs/sync-memory-safety.md).

## Testing changes

- Put small decision tests beside the implementation. Use explicit inputs for
  time, connection state and pending work.
- Group multi-step cases in the feature's `__tests__` directory. Use
  [test-support](src/test-support) for shared fixtures, clocks and simulated
  remote sessions. Keep helpers local when only one feature needs them.
- Run the same [store contract](src/test-support/contracts/store.ts) against
  the in-memory, Dexie and SQLite implementations. Cover host-specific file
  behavior in the host tests.
- [Architecture tests](src/architecture.test.ts) check import cycles, policy
  dependencies, runtime wiring and host access to package exports.

From the workspace root, run the engine, client and both host suites with

```sh
pnpm -C packages/sync-engine test --run
pnpm -C packages/sync-client test --run
pnpm -C apps/obsidian-plugin test --run
pnpm -C apps/cli test --run
```

For performance measurements, see [the sync benchmark guide](../../benchmarks/sync/README.md).
