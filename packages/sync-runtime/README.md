# Rust sync runtime

## Target design

One Rust `SyncRuntime` owns each vault session from startup through shutdown.
It schedules work, resolves conflicts, recovers interrupted writes, and decides
when to advance the [sync cursor](../../docs/sync-cursor-checkpointing.md).

```text
Obsidian plugin ──► sync-runtime-wasm ──┐
                                      ├──► sync-runtime (Rust)
Native CLI (later) ──► sync-native ────┘
```

The plugin creates the runtime directly through the generated Wasm bindings.
Rust calls host implementations of [sync-platform](../../crates/sync-platform)
for vault access, storage, cryptography, and networking. The plugin forwards
vault events to Rust and displays the resulting status.

## Data across Wasm

Keep vault keys and large file buffers in JavaScript. Rust passes
`Uint8Array` handles between host operations and copies only the bytes it
needs to inspect, such as text for a merge. Batch metadata and account for
copies in the [memory budget](../../docs/sync-memory-safety.md).
Both platforms use the same encrypted wire format and local recovery rules.

## Migration status

The [Rust runtime](../../crates/sync-runtime/src/runtime.rs) owns the session,
queues and attached store. The [TypeScript adapter](src/runtime/composition.ts)
constructs the Wasm runtime with one host. Obsidian and the CLI still call the
[TypeScript wrapper](src/runtime/sync-runtime.ts).

1. Switch both callers to the Wasm API and remove the wrapper.
2. Port the CLI to Rust with native platform implementations in
   [sync-native](../../crates/sync-native).

## Build and verify

Install `wasm-bindgen-cli` 0.2.130. Run these commands from the repository root
and commit the regenerated `src/bindings.js` and `src/bindings.d.ts` with Rust changes.

```sh
cargo test --workspace --locked
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
pnpm -C tests/sync-e2e test:e2e
```
