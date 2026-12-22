---
name: sync-regression-tests
description: Use when fixing Synch sync bugs found through simulation or user reports, reducing failing traces, or writing or reviewing sync regression tests. Reproduce user actions and verify observable outcomes without relying on random seeds or implementation details. Choose between Rust World tests, shared scenarios and platform integration tests.
---

# Synch regression tests

Capture the user action that broke a guarantee. A replacement sync engine should be able to run the same test through the public host API. Paths and commands below start at the repository root.

## Choose where the behavior belongs

Search for the same actions and expected outcome first. Extend an existing case when it only lacks an assertion or input variant. Give independently failing behaviors distinct names. Add a second layer only when it exercises a distinct risk.

| What must be reproduced | Where to test it |
| --- | --- |
| Engine behavior across devices, including interrupted transfers, moves, conflicts and restart recovery | Default to the matching module in `simulation/runner/tests/regressions/`. Register new modules in `main.rs`. Use public `World` actions. |
| The same behavior must hold across client implementations or API servers | Use [shared scenarios](../../../simulation/runner/scenarios.json). A new case runs on multiple hosts. Keep timing variants specific to the engine in Rust. |
| CLI persistence, Wasm bindings, plugin lifecycle, mixed clients, transfer limits or upgrades | Use the relevant suite in [tests/integration](../../../tests/integration/). Use `tests/e2e/` when the failure requires a real app, OS watcher or process boundary. |
| An internal safety property such as journal atomicity, lock release or authenticated installation | Keep the precise check beside the owning component. Preserve such checks when moving user guarantees out of internal tests. |
| Incorrect event delivery, fault injection, trace reduction or observation by the test tools | Test the responsible host or runner component directly. |

For example, a moved file losing its history after restart belongs in Rust. If Obsidian also drops a rename while loading, exercise that lifecycle in the plugin suite.

## Reduce the failure

1. Identify the first wrong observation and the expected outcome from the user's actions. Use synthetic paths and bytes. Keep vault data and secrets out of fixtures and logs.
2. For a simulation failure, try the reduced trace first. See [replay instructions](../../../simulation/README.md#explore-schedules-and-replay-failures). A replay mismatch can indicate changed scheduling. Confirm the same symptom before diagnosing the product.
3. Remove unrelated devices, operations and delays. Keep the necessary ordering, missed notification, restart or interruption. Use a public transfer boundary or fault that fails if the requested interruption never occurs. Keep seeds, replay files, scheduler choices and arbitrary sleeps out of permanent tests.
4. If an action is missing, expose the smallest meaningful operation on the host. Keep private device, store and clock access inside the harness.

## Observe before recovery

- Seed a fresh world and retain the original IDs. Use explicit sync order for offline peers. For automatic propagation, call `start_watching` before edits and drive events with `run_until_idle` or `advance_by`. An extra scan, manual sync or `converge` could hide a missed event.
- When interrupted, inspect any required local state **before** recovery. Then perform the recovery action the user would take.
- At the expected point of convergence, check the original devices with `expect_files` or `expect_snapshot`. Specify the full expected paths and bytes independently. All replicas can agree on the same wrong vault.
- Check history against the seeded IDs. A moved file keeps its source ID even when it takes a deleted file's name. A newly created file at the vacated source path needs a fresh ID.
- Only then call `expect_stable` to check fresh-device recovery and another sync without extra uploads or commits. In TypeScript use [replica observations](../../../tests/harness/observations.ts) before joining a fresh peer or initiating another sync.
- Assert exact counts when they express a guarantee such as no duplicate publication. Keep queue layouts, intermediate revisions and scheduler decisions out of user regressions.

### Example for `moves.rs`

The bytes can be correct even when the file inherits the deleted note's history. The ID assertion catches that failure.

```rust
use sync_simulation_host::{Result, harness::World};

#[test]
fn edited_move_keeps_history_at_a_deleted_name_after_restart() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("old.md", b"removed"), ("keep.md", b"original")])?;
    world.delete(0, "old.md")?;
    // The edit reaches disk before the watcher observes the move.
    world.write_unnoticed(0, "keep.md", b"edited");
    world.rename(0, "keep.md", "old.md")?;
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;

    let ids = world.expect_files(&[("old.md", b"edited")])?;
    assert_eq!(ids["old.md"], original["keep.md"]);
    assert_eq!(world.expect_stable()?, ids);
    Ok(())
}
```

## Verify the regression

Run the focused test before the fix when possible. Confirm the intended failure, then rerun after the fix. Verify that the filter actually selected the case. If the fix already exists, use an isolated reproduction when feasible and report any missing pre-fix evidence.

```sh
cargo nextest run --locked -p sync-simulation-runner --cargo-profile simulation --test regressions edited_move_keeps_history
```

Replace the filter with the new test name. Omit it to run the regression target. Use `pnpm test:simulation` for the host, runner and generated smoke runs. Recheck the original failure separately when available.

For shared scenarios, set `expected[].from` to preserve identity and `changes` to the expected server cursor increase. Run `pnpm test:integration:runtime` and the supported client suites. See [test commands and action generation](../../../tests/README.md) before expanding the shared action schema. For a platform-specific test, use its suite and filter, for example `pnpm test:integration:obsidian -t "plugin lifecycle"`.

Follow [AGENTS.md](../../../AGENTS.md) for broader checks. Report the protected behavior, test location, failure observed before the fix and checks run.
