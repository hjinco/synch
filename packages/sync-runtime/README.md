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

## Migration order

1. Move session construction and ownership from the current
   [TypeScript runtime](src/runtime/sync-runtime.ts) into
   [Rust](../../crates/sync-runtime). Expose it through
   [sync-runtime-wasm](../../crates/sync-runtime-wasm).
2. Switch Obsidian and the TypeScript CLI to that API. Remove the TypeScript
   runtime once both callers use the bindings directly.
3. Port the CLI to Rust and supply native platform implementations through
   [sync-native](../../crates/sync-native). The CLI can then drop Wasm.

## Build and verify

Install `wasm-bindgen-cli` 0.2.130. Run these commands from the repository root
and commit the regenerated `src/bindings.js` and `src/bindings.d.ts` with Rust changes.

```sh
cargo test --workspace --locked
pnpm build:wasm
pnpm -C packages/sync-runtime test --run
pnpm -C tests/sync-e2e test:e2e
```
