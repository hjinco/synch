# Design a workload

Pick the smallest [supported workload](../../../../benchmarks/sync/README.md#choose-a-workload) that exercises the changed path. Keep setup outside the timed operation.

- For extra reads on startup, use `reopen` and inspect body reads. For indexing cost, use `initial-scan` and check the number queued.
- For work proportional to vault size, vary the notes dataset while keeping one edit fixed with `single-push` or `single-pull`. Check body transfers and store reads alongside time.
- For scheduling, measure foreground save p95 under `priority` and check background completion. For interruption, use `resume` and verify the final cursor. For a specific failed operation, see [fault recordings](measurement.md).
- For the first sync of a mixed vault, inspect first-note latency and progress before the attachment completes. Keep fixture composition fixed across revisions.

## Extend coverage

1. Define portable fixture rules, roles, setup, actions and expected outcomes in the [catalog](../../../../simulation/scenarios/catalog.json). Check both [TypeScript](../../../../simulation/scenarios/catalog.ts) and [Rust](../../../../simulation/host/src/scenario.rs) readers. Preserve archived inputs when evolving the schema.
2. Restrict unsupported combinations in [planning](../../../../benchmarks/sync/src/planning/). Implement only the advertised clients in the [worker](../../../../benchmarks/sync/simulation/src/workload.rs) and [integration runners](../../../../benchmarks/sync/src/runners/).
3. Check expected bytes, IDs, counts and pending work before any additional sync on the measured device. Check failed and cancelled samples too. Keep encryption and verification active.
4. Update [report validation](../../../../benchmarks/sync/src/reporting/report.ts) and the benchmark guide when the output or command changes. Distinguish unavailable metrics from measured zeros.

Run the applicable checks. These are test targets.

| Change | Command |
| --- | --- |
| Plans, profiles, reports or comparison staging | `pnpm -C benchmarks/sync test` |
| Rust workloads | `cargo nextest run --locked -p sync-simulation` |
| Worker protocol, faults or API remote | `pnpm -C benchmarks/sync test:simulation` |
| Integration isolation or Wasm | `pnpm -C benchmarks/sync test:lifecycle` |
| Native worker | `pnpm -C benchmarks/sync test:native` |
| Shared host behavior | `pnpm test:simulation` and the affected worker checks |
