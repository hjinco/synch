# @synch/sync-engine

[SyncEngine](src/engine/index.ts) plans synchronous changes for one vault.
[SyncEngineContract](src/contracts/engine.ts) defines the operations every
implementation must support. The [runtime](../sync-client/README.md) reads the vault,
executes plans, encrypts transfers and persists results.

## Using an engine

```ts
import { SyncEngine } from "@synch/sync-engine";
import { SyncRuntime } from "@synch/sync-client/runtime";

const runtime = new SyncRuntime({ ...deps, engine: new SyncEngine() });
// Attach the store and run the session.
await runtime.dispose();
```

Omit `engine` to use the same default. Each runtime owns its engine and
disposes it after pending work finishes. Give each vault a fresh instance.
For standalone use, the caller owns disposal.

```ts
const engine = new SyncEngine();
engine.dispatch("start");
const run = engine.status().generation;
engine.dispatch({ kind: "queue", work: "push" });
engine.dispatch("begin-batch");
engine.nextWork(); // { kind: "push", priorityEntryIds: [] }

// After applying an accepted mutation, cursor 11 is still missing.
const checkpoint = engine.checkpoint({ kind: "push", current: 10, accepted: [12] });
engine.applyResult(run, {
  kind: "push", hasMore: false, shouldPullAfterPush: checkpoint.needsPull, stopReason: null,
});
engine.nextWork(); // { kind: "pull" }
engine.dispose();
```

## Planning a sync

| Engine calls | Runtime responsibility |
| --- | --- |
| `updateRules`, `selectPath` | Supply settings when they change and resolve filesystem aliases |
| `planLocalChange`, `filesToHash`, `planReconcile` | Read files, hash selected content and persist mutations |
| `planPull`, `groupPull`, `planConflict`, `mergeText` | Authenticate metadata, reserve paths, supply plaintext for merges and apply writes |
| `planPush`, `planUpload`, `pushBatchSize`, `planRejection` | Stage blobs, commit batches and persist acknowledgements |
| `checkpoint` | Save the proposed cursor after successful application |
| `dispatch`, `nextWork`, `applyResult`, `planRetry` | Report events, execute work and arm timers |

The engine keeps selection rules, the session generation, queued and active
work, and retry counts in memory. Notifications during a batch wait for the
next batch. Stopping clears work. Results from a previous generation cannot
consume new work.

On restart the runtime recovers interrupted writes from the journal and
reads entries and the last saved cursor from `SyncStore`. See
[cursor checkpointing](../../docs/sync-cursor-checkpointing.md).
Host settings and path utilities live in `@synch/sync-engine/rules`.

## Adding a Rust/WASM implementation

Keep the public constructor `new SyncEngine()` when replacing the implementation.
Export the new class from [the package entry point](src/index.ts). It must
implement [SyncEngineContract](src/contracts/engine.ts). If the WASM module
needs asynchronous initialization, load it before constructing the runtime.
Release the Rust instance in `dispose()`.

During migration you can pass a separate implementation as `deps.engine`
and run the same tests against both.

The [contracts](src/contracts) use plain values. Preserve explicit nulls,
array order and numeric precision. Treat arguments as snapshots. Pass
timestamps explicitly. Group indices refer to the input array for that
call. The runtime retains the prepared objects, file handles, encryption
keys, callbacks, timers and transactions.

Register the [shared tests](src/testing/contract.ts) with a factory that
creates a fresh adapter for each case. The factory can load WASM asynchronously.

```ts
import { describe } from "vitest";
import { runEngineTests } from "@synch/sync-engine/testing";

describe("WASM", () => runEngineTests(createWasmEngine));
```

The suite includes [JSON examples](src/testing/decisions.json) and stateful
sequences for changes to rules, retries and restarts. The default engine tests
also run through `withJsonBoundary`, which checks that copying values through
JSON preserves them. This is a test helper. The adapter can choose its own
encoding.

```sh
pnpm -C packages/sync-engine test --run
pnpm -C packages/sync-client test --run
pnpm -C tests/sync-e2e test:e2e
```
