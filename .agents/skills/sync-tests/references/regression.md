# Deterministic engine regressions

Add the case to the matching [domain module](../../../../tests/simulation/regressions/cases/).
Register new modules in `main.rs`. A replacement engine should be able to run the
same test through the public [World API](../../../../tests/simulation/harness/src/lib.rs).
The harness drives the shared host using V3. Keep V2 protocol checks with the runtime or legacy client suite.

## Reduce the failure

1. Identify the first wrong observation and the expected outcome from the user's actions. Use synthetic paths and bytes. Keep vault data and secrets out of fixtures and logs.
2. For a simulation failure, try the reduced trace first. See [simulation and replay](simulation.md). A replay mismatch can indicate changed scheduling. Confirm the same symptom before diagnosing the product.
3. Remove unrelated devices, operations and delays. Keep the necessary ordering, missed notification, restart or interruption. Use a public transfer boundary or fault that fails if the requested interruption never occurs. Keep seeds, replay files, scheduler choices and arbitrary sleeps out of permanent tests.
4. Add missing user actions to `World` in the harness. If the harness needs a new low-level hook, expose it through the host’s [correctness controls](../../../../simulation/host/src/control.rs). Keep device, store and clock internals private to the host.

## Observe before recovery

- Seed a fresh world and retain the original IDs. Use explicit sync order for offline peers. For automatic propagation, call `start_watching` before edits and drive events with `run_until_idle` or `advance_by`. An extra scan, manual sync or `converge` could hide a missed event.
- When interrupted, inspect any required local state **before** recovery. Then perform the recovery action the user would take.
- At the expected point of convergence, check the original devices with `expect_files` or `expect_snapshot`. Specify the full expected paths and bytes independently. All replicas can agree on the same wrong vault.
- Check history against the seeded IDs. A moved file keeps its source ID even when it takes a deleted file's name. A newly created file at the vacated source path needs a fresh ID.
- Only then call `expect_stable` to check fresh-device recovery and another sync without extra uploads or commits. In TypeScript use [replica observations](../../../../tests/harness/observations.ts) before joining a fresh peer or initiating another sync.
- Assert exact counts when they express a guarantee such as no duplicate publication. Keep queue layouts, intermediate revisions and scheduler decisions out of user regressions.

### Example for `moves.rs`

The bytes can be correct even when the file inherits the deleted note's history. The ID assertion catches that failure.

```rust
use sync_simulation_harness::World;
use sync_simulation_host::Result;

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
cargo nextest run --locked -p sync-regressions --cargo-profile simulation --test regressions edited_move_keeps_history
```

Replace the filter with the new test name. Omit it to run the regression target. Use `pnpm test:regression` for all engine cases or `pnpm test:simulation` to include the host, harness, contracts, explorer and generated smoke runs. Recheck the original failure separately when available.
