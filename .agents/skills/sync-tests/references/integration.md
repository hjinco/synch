# Client integration

Choose the suite under [tests/integration](../../../../tests/integration/).
Use root commands to build the appropriate bindings. Filter first when reproducing,
then run the impacted suite without the filter.

| Risk | Suite |
| --- | --- |
| Persistent native vault, SQLite or CLI adapter | `pnpm test:integration:cli` |
| JS bindings, snapshots, transport faults or legacy semantics | `pnpm test:integration:wasm` |
| Headless plugin startup, unload, offline edits, migration or device settings | `pnpm test:integration:obsidian` |
| Mixed clients, replica pulls or server transitions | `pnpm test:integration:interop` |
| Resource limits, cancellation, batching or retry | `pnpm test:integration:transfer` |
| Packaged API upgrade and crash recovery | `pnpm test:integration:upgrade` with Docker |

Inspect shared harness callers. For example, the [Obsidian snapshot tests](../../../../tests/harness/obsidian/snapshots.ts)
run through Wasm for V2 and the plugin suite for V3. A change there warrants both.
Separate stale listing faults before the first read from content changes during
verification. Check the reported stage and the protected bytes.

Use [network controls](../../../../tests/harness/controls.ts) to hold a transfer
with `during` so the request is released even if an assertion fails.
Use a fresh encrypted vault per case. Arrange faults through observable transfer
boundaries. Confirm interruption and inspect local state before restart or retry.
For a deferred read, distinguish completion of one command from eventual convergence.
Check the reason for deferral and that unrelated work can still progress.

Use [passive observations](../../../../tests/harness/observations.ts) before a fresh join,
manual pull or another sync. Assert stability after convergence. If required by the
guarantee, check for duplicate uploads or commits as well as cursor movement.

```sh
pnpm test:integration:obsidian -t "plugin lifecycle"
pnpm test:integration:obsidian
```

For new suite paths or cross-package imports, check [Turbo inputs](../../../../turbo.json)
and [CI routing tests](../../../../scripts/ci-plan.test.mjs). Run `pnpm ci:automation`
to verify the affected jobs. The aggregate `pnpm test:integration` stops on failure.
