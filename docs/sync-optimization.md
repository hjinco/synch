# Sync optimization backlog

Compare each change with the [fixed limits](../crates/sync-resources/src/memory/fixed.rs)
under the same workload. Measure throughput, p95 note latency and peak
memory while large attachments sync. Keep each change independently reversible.

## Scheduling

- [ ] **A01. Adapt HTTP concurrency.** Increase the request limit one slot
  at a time under sustained demand. Reduce it on throttling or growing
  queues. Test latency spikes, bandwidth drops and recovery. Keep increases
  only when throughput improves without delaying note edits.
- [ ] **A02. Tune local work.** Vary CPU jobs, disk reads and CLI read-ahead
  separately. Measure wasted reads and UI delay under CPU and disk contention.
  Verify identical block boundaries and keep Obsidian whole-file reads
  within the memory budget.
- [ ] **A03. Respond to device pressure.** Reduce new work on memory, battery
  or thermal warnings. Let active work drain and fall back to fixed limits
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
