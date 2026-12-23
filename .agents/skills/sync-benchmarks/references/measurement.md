# Interpret samples and failures

Check the exit status, failed samples and expected work before comparing timings. Include failures in the findings. Exclude warmups from measured medians.

| Field | Interpretation |
| --- | --- |
| `metrics.virtualMs` | Modeled elapsed time, including overlapping I/O, timers and optional server delays |
| `metrics.totalMs` | Real elapsed time inside the timed worker operation |
| `sample.wallMs` | Sample cost including setup and cleanup |
| `timings.wallMs`, `timings.buildMs` | Run and build costs. Comparison wall time spans both checkouts |

When virtual duration falls but real duration rises, check dispatch counts, bytes, crypto work and API IPC. Host poll time can include synchronous IPC. Avoid attributing it all to CPU. First-note latency ends at installation or push acknowledgement. Note and foreground p95 describe events within one sample.

For [simulation traces](../../../../benchmarks/sync/README.md#inspect-a-simulation-trace), filter to `measurement`. Compare queued and active slices, cancellations and idle gaps. The critical chain tracks observed dispatch order. Wait and service totals overlap. Use admission counters for exact peaks.

## Recovery

Read the [fault compatibility table](../../../../benchmarks/sync/README.md#inject-a-fault-and-replay-it). Verify the requested fault fired. Compare time to first recovered file and full convergence. Check retries, accepted revisions, pending work and file identities. Duplicate bytes use a separate fault-free reference and can include framing differences.

Set `REPLAY` to the report's `sample.replayFile`. Trace events and [explorer schedules](../../sync-tests/references/simulation.md) use separate formats. Replay first. For a reproduced failure only, set `REDUCED` to a fresh output path before reducing.

```sh
pnpm bench:sync -- --replay "$REPLAY"
pnpm bench:sync -- --reduce "$REPLAY" --output "$REDUCED"
pnpm bench:sync -- --replay "$REDUCED"
```

A reproduced failure exits with an error. Distinguish the same trigger, failure stage and symptom from a divergent history or worker startup failure. Preserve the original recording.
