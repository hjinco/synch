# Native CLI adapter design

The CLI still runs through Wasm. A native CLI can use
[`SyncRuntime<S, T>`](../crates/sync-runtime/src/application/runtime.rs) directly.
Keep command parsing, account selection, prompts and exit codes in the CLI.
Put reusable OS adapters alongside [NativeCrypto](../crates/sync-native/src/crypto.rs).
The Obsidian plugin continues to use the JS host.

## Run a single sync

The native crate provides a local executor, cryptography and the
[`sync_once` command](../crates/sync-runtime/src/application/command.rs).
The caller supplies an open vault host. The
[native round-trip tests](../crates/sync-runtime/src/test_support/sync/roundtrip/live/application.rs)
use in-memory files, storage and a scripted peer. The production filesystem,
SQLite, account and network adapters still live in the TypeScript CLI.

```rust
let result = executor.run(sync_native::sync_once(host, |_| Ok(())))?;
```

Check `result.complete` before reporting success. The callback receives the
scan before the connection opens. The command consumes the host, closes the
store and releases the session even if sync returns an error. Drive the future
to completion so cleanup can finish. If sync and cleanup both fail, the
command returns the sync error.

Build the host around these shared components.

- [LiveSession](../crates/sync-runtime/src/application/resources.rs) owns
  connection lifetimes, transfers, the retry cache and journal replay. Pass
  the vault byte budget and tasks from the same native executor that runs
  the command. Keep file bytes in `Vec<u8>` on native and `Uint8Array` on Wasm.
- [TransferHost](../crates/sync-runtime/src/application/driver.rs) supplies
  the socket, store and file adapters. Implement
  [PullPlatform and PullStore](../crates/sync-runtime/src/application/pull.rs)
  and return `PullWorkspace::open` from `pull_workspace`. Scheduled pulls,
  recovery and read-only pulls then share selection and payload handling.
  Push uses the attached store for marker checks and cursor checkpoints.
- [AuxiliaryHost](../crates/sync-runtime/src/application/isolated.rs) opens
  authenticated sockets for history and read-only pulls. The runtime keeps
  their cancellation lifetimes separate from the live connection.
- [BlobTransfers](../crates/sync-runtime/src/application/blobs.rs) queues
  requests and supplies a check to run before each transport attempt.
  Obtain it from `LiveSession::blob_transfers` for downloads and
  `LiveSession::upload_content` for uploads with the session retry cache.
- [Local operations](../crates/sync-runtime/src/application/local.rs) capture
  the store and its path coordinator together. Use `observe` for watcher
  changes and `restore_config` for settings. Supply a `JournalSource` to
  `LiveSession::replay_writes` so concurrent callers share recovery work.
- [ApplicationHost](../crates/sync-runtime/src/application.rs) supplies scans,
  event registration, session availability and diagnostics. Deliver timers
  to `SyncRuntime::tick`. Implement `CommandHost` for one-shot cleanup.

Run `cargo test -p sync-runtime --lib native_command` to exercise encrypted
exchange and cleanup. Run `cargo test -p sync-native` to check detached
transfer execution and shutdown.

For a long-lived host, call the runtime methods directly.

| Command | Rust entry point |
| --- | --- |
| Bidirectional sync | `sync_once` reports the scan before connecting. Check `SyncResult.complete` before returning success. |
| Read-only replica | `pull_only` checks pending local mutations and owns the isolated socket. |
| Watch | `start_watching` registers events before the initial scan. Send ambiguous events to `request_reconcile` and await `stop_watching` on exit. |

## One session per open vault

Run the core on a local executor. Its futures can hold `Rc` across awaits.
Send blocking file and SQLite work to workers with owned inputs. Return the
result to the owning session before publishing events. Never hold a database
transaction across a network request or a prompt.

The command opens credentials, resolves the vault and takes the existing
[process lock](../apps/cli/src/host/lock.ts) before opening a writable store.
Both CLIs must recognize each other's live locks and stale lock recovery.
Attach the store and coordinator together. On shutdown stop the event source
and await `SyncRuntime::dispose` with the SQLite close and host release callbacks.
Release the lock last. Preserve unfinished journals for the next run.

## Adapter contracts

| Native component | Existing contract | First verification |
| --- | --- | --- |
| SQLite | [Tables](../crates/sync-runtime/src/store.rs), SessionStore and the [CLI schema](../apps/cli/src/host/sqlite-store/schema.ts) | Read a TS-created copy, write a mutation in Rust and reopen it in TS. Compare cursor, dirty rows, path indexes, encrypted blobs and journals. |
| Vault | [Writer](../crates/sync-runtime/src/vault.rs), scan and workspace ports | Replay the CLI symlink, rename and conditional-write cases. Detect replacement during reads. A failed compare must leave the newer file intact. |
| Crypto and content | [sync-platform](../crates/sync-platform/src/lib.rs) and NativeCrypto | Replay [shared vectors](../packages/sync-runtime/tests/fixtures/README.md). Apply the shared byte budget to reads and transfers. Keep vault keys local. |
| HTTP and socket | [Transport conventions](../crates/sync-runtime/src/transport.rs), [connection traits](../crates/sync-runtime/src/scheduler/connection.rs) and the realtime session | Exercise token expiry, close codes, cancellation and heartbeat deadlines with a scripted peer. Never log authorization headers or socket credentials. |
| Clock and watcher | Scheduler timers and [CLI change source](../apps/cli/src/host/change-source.ts) | Use monotonic deadlines and wall time for persisted timestamps. Replay ordered renames and a late event after stop. |

SQLite must run the plan's reads, decision and writes in one transaction.
Map absent path keys to SQL NULL. Keep fractional file times and the original
physical path. Commit a cursor only after the corresponding writes are durable.
Test interruption between installing a file and clearing its journal.

Match the [CLI account lifecycle](../apps/cli/src/app/context.ts) and
[secret storage](secret-storage-migration.md). Resolve the current vault
and recheck authorization and file selection before each retried request.
Send encrypted blob bytes directly. Feed server failures back to the core
so duplicate uploads, pauses and stale cursors use the same decisions as Wasm.

## Delivery order

1. Implement read-only status against a copied store. Verify existing paths,
   account identity and output without creating or migrating a database.
2. Implement writable transactions, locking and recovery. Test both directions
   of store interchange before opening an existing vault for writes.
3. Connect a scripted socket and run `AuxiliaryHost::pull_only`.
   Verify rejection of pending local edits, interrupted downloads and rollback.
   Pull writes local files even though it never uploads.
4. Add push and one-shot sync, then watch and reconnect. Compare exit codes,
   notices and persisted results with the TS commands. Exercise shutdown during
   each operation and resume with the other CLI.

Keep the SQLite format compatible through the transition so either CLI can
resume after the other exits. Any incompatible schema change needs a separate
migration and rollback plan.
