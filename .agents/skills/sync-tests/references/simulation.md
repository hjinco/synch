# Exploration and replay

Use `pnpm test:explore` for generated schedules in ordinary and race-edits modes.
Use `pnpm test:simulation` to include host, regression, Rust contract and explorer tests.
The [nightly workflow](../../../../.github/workflows/sync-simulation.yml) saves failing
traces. To run a range, pass the first seed and count. Add `--race-edits` before
the seed to edit during transfers. Set `TRACE` to a fresh output path before recording.

```sh
cargo run --locked --profile simulation -p sync-simulation-explorer -- 1 32
cargo run --locked --profile simulation -p sync-simulation-explorer -- --race-edits --record 42 "$TRACE"
```

1. Record the commit, mode, seed and first incorrect observation. Check the batch
   summary for worker failures and unrun ranges. A failed shard can contain multiple failures.
2. Look in `target/simulation-failures` or `SYNCH_SIMULATION_OUTPUT` for the matching
   attempt. Set `TRACE` to the trace file path. Replay `reduced.json` first, then `original.json` if needed.

   ```sh
   cargo run --locked --profile simulation -p sync-simulation-explorer -- --replay "$TRACE"
   ```

3. If the recorded schedule no longer matches, check the original revision before
   attributing the failure to the engine. Verify the same observable symptom.
4. Convert the minimal actions into a [regression](regression.md). Test incorrect
   clock, event or fault delivery in the [host](../../../../tests/simulation/host/).
   Test generation, shrinking and replay errors in the [explorer](../../../../tests/simulation/explorer/).
