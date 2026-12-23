# Simulation and replay

## Choose the test owner

- Test virtual time, I/O, remote adapters and fault delivery in the [shared host](../../../../simulation/host/). Test device orchestration, watcher events and assertions in the [World harness](../../../../tests/simulation/harness/). The benchmark worker must remain usable without the harness.
- Test schedule generation, shrinking and replay in the [explorer](../../../../tests/simulation/explorer/). Turn a known engine failure into a [fixed regression](regression.md).
- For [shared profiles and workload definitions](../../../../simulation/README.md), run `pnpm -C benchmarks/sync test`. For worker execution or replay changes, also run `pnpm -C benchmarks/sync test:simulation`. Check Rust workload changes with `cargo nextest run --locked -p sync-simulation`. Follow [AGENTS.md](../../../../AGENTS.md) when deciding whether to measure performance.
- Keep portable client guarantees in the [contract scenarios](contracts.md). The [simulation catalog](../../../../simulation/scenarios/catalog.json) defines workload fixtures and actions.

## Explorer schedules

Use `pnpm test:explore` for generated schedules in ordinary and race-edits modes.
Use `pnpm test:simulation` to include host, harness, regression, Rust contract and explorer tests.
The [nightly workflow](../../../../.github/workflows/sync-simulation.yml) saves failing
traces. To run a range, pass the first seed and count. Add `--race-edits` before
the seed to edit during transfers. Set `TRACE` to a fresh output path before recording.

```sh
cargo run --locked --profile simulation -p sync-simulation-explorer -- 1 32
cargo run --locked --profile simulation -p sync-simulation-explorer -- --race-edits --record 42 "$TRACE"
```

To record under a specific environment, use the profile wrapper instead of the
default recording command. The second `--` separates profile options from explorer
arguments. Replay directly with Cargo below. The recording carries its own settings.

```sh
pnpm explore:sync -- --env mobile --memory-mib 96 -- --race-edits --record 42 "$TRACE"
```

1. Record the commit, profile, mode, seed and first incorrect observation. Check the batch
   summary for worker failures and unrun ranges. A failed shard can contain multiple failures.
2. Look in `target/simulation-failures` or `SYNCH_SIMULATION_OUTPUT` for the matching
   attempt. Set `TRACE` to the trace file path. Replay `reduced.json` first, then `original.json` if needed.

   ```sh
   cargo run --locked --profile simulation -p sync-simulation-explorer -- --replay "$TRACE"
   ```

3. If the recorded schedule no longer matches, check the original revision before
   attributing the failure to the engine. Verify the same observable symptom.
4. Convert the minimal actions into a [regression](regression.md) once the engine failure is confirmed.

## Benchmark fault recordings

For a report's `sample.replayFile`, use the [benchmark recovery guide](../../sync-benchmarks/references/measurement.md#recovery).
For workload selection and performance analysis, use
[sync-benchmarks](../../sync-benchmarks/SKILL.md).
