# Maintaining sync-runtime

[SyncRuntime](src/application/runtime.rs) coordinates one attached store and its
connection. The [scheduler](src/scheduler/runner.rs) chooses when to run. The
[transfer driver](src/application/driver.rs) pairs the socket with the attachment
that admitted the work. A detach invalidates outstanding reads even when the
same store is reattached.

The [native](../sync-native/src/session/pull.rs) and
[Wasm](../sync-runtime-wasm/src/pull.rs) adapters implement the platform
contracts. Keep decisions shared in this crate. See the
[sync protocol](../../docs/sync-v3.md) for the wire format and encryption design.

## Following a pull

Start at [Operations::pull](src/operations.rs) for a writable session.
A scheduled pull ensures a scan has run. Targeted recovery follows dependencies
for specific entries and leaves the global listing cursor alone. A pull-only
replica has separate [admission checks](src/application/runtime.rs).

| Step | Code to read | What can change |
| --- | --- | --- |
| List | [pull_once](src/pull/service.rs), [listing](src/pull/listing.rs) | Recover interrupted writes for a writable vault, authorize, then decrypt page metadata. The next page may load while the current window applies. |
| Plan | [planning](src/pull/planning.rs), [placement](src/pull/placement.rs), [content](src/pull/content.rs) | Resolve path claims, dependent moves and content reuse. A deferred entry limits the checkpoint. |
| Prepare | [preparation](src/pull/preparation.rs), [pending edits](src/pull/pending.rs), [payloads](src/pull/payload.rs) | Reserve memory, compare disk observations and prepare bytes. This can populate the encrypted cache or record a local edit and request a new plan. |
| Order effects | [Application::build](src/pull/application/build.rs) | Plan conflict copies and release old paths before moves. Install the group before recording its new revisions. |
| Apply | [window](src/pull/window.rs), [execute](src/pull/execute.rs), [writes](src/pull/execute/writes.rs) | Apply in manifest order. Hold entry and path locks through revalidation, writes and rollback. Release them before recording a concurrent edit. |
| Checkpoint | [PullRun](src/pull/run.rs), [checkpoint](src/checkpoint.rs) | Advance only after a successful window, stopping before the first deferred sequence. A failed prefetch does not undo a completed checkpoint. |

The window owns each reservation through application. [Download](src/pull/payload/download.rs)
authenticates and verifies remote bytes before caching or exposing them.
[Merge preparation](src/pull/payload/merge.rs) seals recovery data.
[Installation](src/pull/payload/install.rs) uses the same host buffers and
reservation. Release map borrows before awaiting the host. A declined
conditional write must never fall through to an unconditional overwrite.

## Failures and recovery

| Failure | What the caller can do |
| --- | --- |
| `BeforeWrite` | A stale plan or changed file can trigger a bounded retry. Completed groups stay applied. |
| `Interrupted` | A mutation may have happened. Attempt to restore the locked store records together. Leave partial file changes to recovery on the next pass. |
| `AfterCommit` | Keep the committed records. Cleanup or notification failed, so leave the window unacknowledged. |

[Journal discovery](src/recovery/journal.rs) reserves memory before loading
ciphertext and retries stale discovery. Once replay starts, an error leaves
the intent for another pass. A renamed file outside selection defers cleanup.
Only a resolved replay can remove its journal. An incomplete pass must not
stay cached in the [replay gate](src/recovery/gate.rs).

For a journaled text replacement, [save the prepared intent](src/recovery/host/merge.rs)
before writing and mark it installed after success. The
[merge planner](src/recovery.rs) also recognizes installation from the remote
revision and blob. It infers a rebased edit from the pending base. If the
pending, local and disk state still agree, cleanup preserves that edit.
[Replay](src/recovery/replay.rs) backs up ambiguous partial text before repair.

## Local changes and push

[Watcher events](src/local/events.rs) and [scans](src/reconcile/service.rs)
produce local updates. [Reconcile](src/store/ops.rs) maps them to storage.
An omitted `dirty` preserves the pending mutation unless explicitly cleared.
A wire value of `null` clears it. Keep the store decision synchronous inside
the transaction so IndexedDB and SQLite can apply the same plan.

[PushService](src/push/service.rs) drains pending changes. [Commit](src/push/commit.rs)
validates the complete reply in request order. [Acceptance](src/push/acceptance.rs)
locks the affected entries and paths and retries conditional store writes
against fresh snapshots. Push acknowledgements only advance a contiguous
cursor. A gap requires a pull.

## Choosing a test

- Use [decision tests](tests/recovery.rs) for journal state combinations and
  [host tests](src/recovery/host/tests.rs) for interrupted writes and cleanup.
- Use [scripted failures](src/test_support/sync/failures.rs) for commit boundaries
  and [paired devices](src/test_support/sync/roundtrip.rs) for encrypted round trips.
- In [test support](src/test_support.rs), `run_immediate` requires one poll.
  Use `run_ready` for cooperating tasks or a `Gate` to pause at a specific await.
- [Architecture tests](tests/architecture.rs) check explicit module references
  for cycles, including root re-exports.

Run from the repository root.

```sh
cargo test --locked -p sync-runtime
cargo clippy --locked -p sync-runtime --all-targets --no-deps -- -D warnings
```

For shared host changes, also run the workspace tests and rebuild Wasm before
testing the TypeScript consumers.

```sh
cargo test --locked --workspace
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
pnpm -C apps/obsidian-plugin test --run
```
