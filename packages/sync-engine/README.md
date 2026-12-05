# @synch/sync-engine

This package makes synchronous decisions for Synch. Import functions from
`@synch/sync-engine`. The package has no runtime dependencies.

```ts
import { planPullPath, getContiguousAcceptedCursor } from "@synch/sync-engine";

planPullPath({
  reserved: false,
  owner: "external",
  deferExternal: true,
  preferLatest: false,
}); // "defer"

getContiguousAcceptedCursor(10, [11, 13]); // 11
```

## Responsibilities

| Module | Decisions |
| --- | --- |
| `rules` | Select files and vault settings, classify reserved and incompatible paths |
| `reconcile` | Reuse hashes, refresh local metadata, restore scan baselines and plan deletes |
| `pull` | Choose managed path owners and resolve destination collisions |
| `push` | Check mutation versions and blob reuse, size commit batches and advance gap-free cursors |
| `conflict` | Compare pending changes, choose conflict copies and merge Markdown |
| `scheduler` | Select work, transition loop state and calculate retry delays |

[Sync client](../sync-client/README.md) still assembles pull windows, prepares
uploads and runs scans. It reads the store and vault, decrypts metadata,
executes writes and recovers interrupted work. For example, when the engine
returns `"conflict"`, the client checks disk for an available copy path.

## Porting a decision to Rust

Keep inputs and outputs representable as plain data. Pass timestamps explicitly.
Report changes in the result so callers can detect them after serialization.
Keep keys, file handles, callbacks, timers and storage transactions in the client.

[Decision examples](src/decisions.json) provide shared inputs and expected
outputs for pull paths, batches, cursors and text merges. The [contract tests](src/decisions.test.ts)
run them against the TypeScript exports. Run the same cases against each Rust
implementation before switching callers. The examples use synthetic data.

```sh
pnpm -C packages/sync-engine test --run
pnpm -C packages/sync-client test --run
```
