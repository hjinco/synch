# Sync optimization backlog

Compare revisions under the same workload and [resource limits](../crates/sync-resources/src/memory/profile.rs). Measure throughput, p95 note latency and peak
memory while large attachments sync. Keep each change independently reversible.

## Scheduling

CLI and Obsidian use the [adaptive scheduler](../crates/sync-resources/src/memory/adaptive.rs)
for all device profiles.
Run `pnpm -C tests/sync-e2e test:adaptive` to exercise the adaptive profiles.

| Client | CPU | Disk | HTTP start → cap | Blocks start → cap | Lookahead |
| --- | ---: | ---: | ---: | ---: | ---: |
| CLI | Available parallelism | 8 | 12 → 32 | 4 → 8 | 24 |
| Obsidian desktop | 8 | 8 | 12 → 32 | 4 → 8 | 24 |
| Obsidian mobile | 4 | 4 | 8 → 8 | 2 → 2 | 6 |

CPU and disk start at their caps. As HTTP approaches the dispatch window,
the block target grows to keep work queued, then contracts on backoff.

- The [device memory budget](../crates/sync-resources/src/memory.rs)
  uses 20% of reported RAM up to 512 MiB on desktop and 10% up to 256 MiB
  on mobile. Missing or invalid RAM readings fall back to the ceiling.
  CLI currently supplies no RAM reading and uses 512 MiB.
  Host and caller limits can lower the budget. The protected allowance
  comes out of this budget and stays at most 24 MiB on desktop and CLI
  or 8 MiB on mobile.
- Read `scheduling_snapshot()` for current targets, active and queued permits,
  and payload counts. A read-and-hash requests both CPU and disk.
- Apply a complete decision with `set_scheduling_targets()`. Targets must
  stay positive and within the resolved caps. The block window starts at
  `initial_blocks` and can grow to `max_blocks`. CPU, disk and lookahead
  start at their caps. Manually changing the block target pins that width
  until the caller restores the snapshot's `baseline`.
- A decrease lets existing grants drain. An increase rechecks queued work
  and wakes producers across sessions. Byte limits and the protected
  allowance stay fixed.
- Scans check the current width when refilling hash jobs and keep the
  original host cap. Push and pull check again before dispatch, splitting
  buffered work if the window shrank during preparation.
- Enable admission metrics before the measured work. Compare `scheduling`
  peaks and target changes with `stageTimings` wait and service times.
  Each peak is independent. The snapshot is available without metrics.

- [x] **A01. Adapt HTTP concurrency.** The [HTTP controller](../crates/sync-resources/src/memory/adaptive.rs)
  shares one target across V3 sessions on a budget. Start with 12 requests
  on desktop and CLI or 8 on mobile. The ceiling is `max_blocks + lookahead`
  (32 or 8 by default). Host and caller limits also apply. A constrained
  initial window leaves one request queued when more blocks can be admitted.
  - Sample successful ciphertext PUTs and GETs under sustained demand.
    Probe one extra slot and keep it only for at least 5% more bytes per
    millisecond without higher note p95 or a service time spike. Note
    timing runs from payload queueing through the HTTP reply.
  - Halve the target on throttling, growing queues or a simultaneous
    service time increase and throughput drop. Coalesce congestion for
    500 ms and wait 5 seconds before trying an increase again.
  - Run `pnpm build:wasm` then `pnpm bench:sync -- --suite scheduling --iterations 3`.
    Each Node/Wasm scenario uses 240 notes and one 8 MiB attachment with
    40 ms transfer delay. Pull also drops and restores bandwidth.
    Compare throughput, charged memory, RSS and note completion p95 from
    sync start.
- [x] **A02. Tune local work.** Call `set_local_tuning(LocalTuning { ... })`
  on a scheduled budget to select CPU, disk and CLI read-ahead independently.
  The [local policy](../crates/sync-resources/src/memory/tuning.rs) shares the HTTP scheduler’s budget. Production enables CPU and disk tuning. CLI read-ahead remains off.
  - With queued demand, try one fewer permit when at
    least 8 of 16 saturated completions took 8 ms or more. Undo the trial
    if the next batch stays slow or its completion rate falls by over 10%.
    A break in demand clears the batch and rolls back an unfinished trial.
    Exclude jobs started before the trial. Existing grants drain normally.
    Retry higher concurrency after recovery.
  - Scans keep atomic read-and-hash admission. The local counters separate
    digest time from file access including identity checks. These durations
    include host waits and can overlap across files. Unsplit combined stages
    contribute only to `stageTimings.readAndHash`.
  - [CLI planning](../crates/sync-native/src/session/manifest/read_ahead.rs)
    starts with reads up to 128 KiB. Four fast full reads double the request
    size up to the reserved window. A slow read halves it down to 16 KiB or
    the smaller file limit. The reservation still covers the maximum buffer.
    `planning.discardedBytes` counts bytes from failed or cancelled planning
    passes and plans whose digest no longer matches the expected file.
  - Run the [local scheduling suite](../benchmarks/sync/README.md#local-scheduling)
    to measure each workload across revisions.
- [ ] **A03. Respond to device pressure.** Reduce new work on memory, battery
  or thermal warnings. Let active work drain and restore the starting targets
  when signals disappear. Test missing signals, suspension and recovery.

## Transfers

- [ ] **A04. [Batch small requests](sync-batching.md).** Evaluate PUT and GET
  separately. Measure request counts and time to the first committed note.
  Test priority edits, partial replies and fallback to individual requests.
- [ ] **A05. [Reduce CLI file reads and downloads](sync-block-reuse.md).**
  Evaluate selective upload reads and local block reuse independently.
  Report disk and network savings separately. Test source replacement
  and concurrent edits.
- [ ] **A06. [Resume interrupted downloads](sync-download-resume.md).**
  Verify the staged prefix before resuming a manifest download. Restart
  safely if the staging file changed. Compare bytes reread and fetched
  with a full restart.
