# @synch/sync-engine

Create one `SyncEngine` per vault. The engine plans changes synchronously
from plain data. The [runtime](../sync-client/README.md) reads the vault,
executes plans, encrypts transfers and persists results.

```ts
import { SyncEngine } from "@synch/sync-engine";

const engine = new SyncEngine();
engine.dispatch("start");
const run = engine.generation;
engine.queue("push");
engine.beginBatch();

engine.nextWork(); // { kind: "push", priorityEntryIds: [] }

// After the runtime has applied the accepted mutation to the store,
// check whether the acknowledgement also advances the pull cursor.
const checkpoint = engine.checkpoint({ kind: "push", current: 10, accepted: [12] });
// Cursor 11 still needs to be pulled. The safe cursor is 10.
engine.applyResult(run, { kind: "push", hasMore: false, shouldPullAfterPush: checkpoint.needsPull });
engine.nextWork(); // { kind: "pull" }
```

## Planning a sync

| Engine call | Runtime responsibility |
| --- | --- |
| `updateRules` | Supply current device rules and the host's configuration directory |
| `filesToHash`, `planReconcile` | Resolve aliases, hash selected files, encrypt and store the resulting mutations |
| `planPull`, `groupPull` | Read authenticated metadata and path owners, reserve conflict paths, apply dependent changes together |
| `planPush`, `pushBatchSize`, `planRejection` | Read pending rows, stage blobs, commit batches and persist acknowledgements |
| `checkpoint` | Supply the durable cursor, then save the proposal after successful application |
| `nextWork`, `applyResult`, `requeue` | Run work, report completion or retry unfinished work, and arm timers |

The engine keeps the current session generation, queue, active batch, retry
count and selection rules in memory. Notifications received during a batch
wait for the next batch. Stopping a session clears its work. A completion
from a previous generation cannot consume new work.

On restart, the runtime recovers interrupted writes from the journal and
reads the cursor and entries from `SyncStore`. If saving a checkpoint fails,
the next attempt starts at the last saved cursor. See
[cursor checkpointing](../../docs/sync-cursor-checkpointing.md).

Host settings and path utilities are available from `@synch/sync-engine/rules`.

## Porting to Rust and WebAssembly

Keep file handles, encryption keys, callbacks, timers and storage transactions
in the runtime. Pass timestamps explicitly. Group indices refer to the input
array for that call. The runtime retains the corresponding prepared objects.

Run the [shared cases](src/decisions.json) against each implementation. They
cover renames, dependent pull paths, push selection, batch sizes, cursors and
text merges. The [session tests](src/engine.test.ts) exercise retries and restarts.

```sh
pnpm -C packages/sync-engine test --run
pnpm -C packages/sync-client test --run
```
