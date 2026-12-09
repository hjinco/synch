# Rust sync runtime

The Obsidian plugin and the TypeScript CLI each pass one
[SyncRuntimeDeps](src/host/platform.ts) object to
[createSyncRuntime](src/runtime/host.ts). The factory passes that same object
to Wasm alongside per-session JavaScript resources such as sockets and
timers. It returns the generated `SyncRuntime` instance.

The [Rust runtime](../../crates/sync-runtime/src/runtime.rs) owns the session,
queues and attached store. It schedules work, resolves conflicts, recovers
interrupted writes and decides when to advance the
[sync cursor](../../docs/sync-cursor-checkpointing.md).

TypeScript supplies vault access, storage, cryptography, networking and UI
callbacks. Call `dispose()` to stop the session and drain pending work.
The caller can then close the store with `closeStore()` or take it back with
`detachStore()`.

## Data across Wasm

Keep vault keys and large file buffers in JavaScript. Rust passes
`Uint8Array` handles between host operations and copies only the bytes it
needs to inspect, such as text for a merge. Batch metadata and account for
copies in the [memory budget](../../docs/sync-memory-safety.md).
Both platforms use the same encrypted wire format and local recovery rules.

## Native CLI

When porting the CLI to Rust, implement the
[sync-platform](../../crates/sync-platform) interfaces in
[sync-native](../../crates/sync-native) so the CLI can call the Rust runtime
directly. Obsidian will continue to use Wasm.

## Tests

Test sync decisions, ordering and recovery in Rust. The shared
[in-memory store](../../crates/sync-runtime/src/store/fixture.rs) applies the
same transaction plans as the platform stores. Use controlled futures to
exercise concurrent edits and interrupted writes.

Keep TypeScript coverage for Wasm values, JavaScript errors, callbacks and
platform I/O. Pull tests use the Rust scheduler and check the vault, persisted
cursor and callbacks. Both applications use the production Wasm module in tests.

Only runtime suites that inspect individual upload batches or interrupt a push
import `test-support/adapter` first. This selects the build with the Cargo feature
`adapter-tests`, which adds `testPush`. Every handle in a suite must come from
the same Wasm instance.
End-to-end tests exercise the server protocol.

## Build and verify

Install `wasm-bindgen-cli` 0.2.130. Run these commands from the repository root
and commit both generated binding pairs with Rust changes. Keeping
`bindings` and `adapter-bindings` in source control lets contributors run
the TypeScript tests without installing Rust. CI checks both application bundles
with `scripts/check-sync-bundle.mjs` to ensure they contain only the production module.

```sh
cargo test --workspace --locked
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
pnpm -C tests/sync-e2e test:e2e
```
