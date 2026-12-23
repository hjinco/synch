# Shared sync simulation

The correctness tests and the [sync benchmarks](../benchmarks/sync/README.md)
both depend on this directory. Keep test assertions, workload selection and
report formatting in the drivers.

| Change | Location |
| --- | --- |
| Virtual clock, network, vault, store, faults or remote adapters | [Rust host](host/src/lib.rs) |
| Datasets, actions and expected outcomes | [Versioned catalog](scenarios/catalog.json), read by [Rust](host/src/scenario.rs) and [TypeScript](scenarios/catalog.ts) |
| Network, disk, memory and server profiles | [Environment files](environments/) and [loader](config/environment.ts) |
| Device orchestration and assertions | [World](../tests/simulation/harness/src/lib.rs) |
| Seed generation, replay and fixed regressions | [Explorer](../tests/simulation/explorer/) and [regressions](../tests/simulation/regressions/) |
| Timed Rust workloads | [Benchmark worker](../benchmarks/sync/simulation/src/workload.rs) |
| Command parsing, plans, execution, measurements and reports | [CLI](../benchmarks/sync/src/cli/), [planning](../benchmarks/sync/src/planning/), [runners](../benchmarks/sync/src/runners/), [measurement](../benchmarks/sync/src/measurement/) and [reporting](../benchmarks/sync/src/reporting/) |

The harness enables the host's `correctness` feature to choose the order
of ready operations. The benchmark worker uses the host's `api` feature and
advances virtual time according to the selected profile. The memory remote
keeps simulated data in process. The API remote runs the Bun engine through
local pipes and uses temporary SQLite files. Both drivers use fresh vault keys.

## Reproduce a schedule

Run from the repository root. Use a fresh output path for each recording.

```sh
pnpm explore:sync -- --env simulation/environments/mobile.json --memory-mib 96 -- --record 7 /tmp/synch-7.json
cargo run --locked --profile simulation -p sync-simulation-explorer -- --replay /tmp/synch-7.json
```

The previous `pnpm -C benchmarks/sync explore` command and
`benchmarks/sync/environments/*.json` profile paths remain supported.
Benchmark replay files have a separate [replay command](../benchmarks/sync/README.md#inject-a-fault-and-replay-it).

Use `pnpm test:simulation` for correctness and `pnpm -C benchmarks/sync test`
for the benchmark definition and report tests.
