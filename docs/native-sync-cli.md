# Native CLI adapter design

The CLI still runs through Wasm. A native CLI can use
[`SyncRuntime<S, T>`](../crates/sync-runtime/src/application/runtime.rs) directly.
Keep command parsing, account selection, prompts and exit codes in the CLI.
Put reusable OS adapters alongside [NativeCrypto](../crates/sync-native/src/crypto.rs).
The Obsidian plugin continues to use the JS host.

Implement [ApplicationHost](../crates/sync-runtime/src/application.rs) for the
native session. Supply file scans, watcher registration, session availability
and diagnostic callbacks. Deliver timer callbacks to `SyncRuntime::tick`.
The [native tests](../crates/sync-runtime/src/test_support/sync/roundtrip/live/application.rs)
exercise the same operations that the TypeScript CLI calls through Wasm.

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
3. Connect a scripted socket and implement one-shot pull through `Replica`.
   Verify rejection of pending local edits, interrupted downloads and rollback.
   Pull writes local files even though it never uploads.
4. Add push and one-shot sync, then watch and reconnect. Compare exit codes,
   notices and persisted results with the TS commands. Exercise shutdown during
   each operation and resume with the other CLI.

Keep the SQLite format compatible through the transition so either CLI can
resume after the other exits. Any incompatible schema change needs a separate
migration and rollback plan.
