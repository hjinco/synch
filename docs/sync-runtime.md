# Sync runtime resource management

**Remaining work · 2026-12-19** · Obsidian desktop, mobile and Rust CLI

Keep note edits responsive while large attachments sync. Validate each
host on real devices before changing production defaults. Use the measured
fixed profiles as the baseline for later tuning.

## Implementation TODO

### Phase 2. Integrate v3

- [ ] **V09. Validate host profiles (deferred until v3 is feature complete).**
  Before release or any change to production defaults, run the
  [device checks](#validation) for CLI, desktop and
  [plugin-only mobile](sync-v3.md#plugin-only-mobile-support).
  Record the supported operations, measured peaks and largest safe snapshot
  per profile. Compare pending files and note latency with the current client.
  Exercise [rollback](#rollout-and-rollback)
  with a pending edit and an interrupted installation.

### Phase 3. Tune from measurements

Start after measuring the fixed profiles. Keep each optimization independently
reversible. These experiments do not gate the first v3 release.

- [ ] **A01. Tune transport concurrency.** Implement the [feedback loop](#adaptive-policy)
  for HTTP first. Replay latency jumps, bandwidth drops, throttling and
  recovery. Compare useful throughput and note latency with fixed limits.
- [ ] **A02. Tune local work.** Adjust CPU permits, then disk concurrency
  and CLI read-ahead independently. Test slow storage, busy workers and an
  unresponsive UI. Verify unchanged cuts and fewer wasted reads.
- [ ] **A03. Respond to device pressure.** Lower working targets on memory,
  battery or thermal signals where available. Test missing signals, pause,
  background termination and recovery without invalidating active grants.
- [ ] **A04. Evaluate small request batches.** Follow the
  [batching proposal](sync-batching.md). Measure PUT and GET separately.
  Test priority bypass, partial replies and fallback to individual requests.
- [ ] **A05. Evaluate selective I/O on the CLI.** Measure [selective upload
  reads and local download reuse](sync-block-reuse.md) independently. Verify source
  replacement falls back safely and report disk and network savings separately.
- [ ] **A06. Evaluate download resume.** Apply the [verified prefix rules](sync-download-resume.md).
  Compare bytes reread and downloaded after interruption. A replaced stage
  must never be trusted.

## Device test profiles

Compare these [fixed profiles](../crates/sync-resources/src/memory/fixed.rs)
with the release configuration in isolated vaults. Apply lower host and
caller limits. Share the byte ceiling across simultaneous uploads, downloads
and local work. Measure process RSS separately.

| Resource | Obsidian desktop | Obsidian mobile | Rust CLI |
| --- | ---: | ---: | ---: |
| Local input | Whole file | Whole file | Bounded stream |
| Shared byte ceiling | 160 MiB | 64 MiB | 160 MiB |
| Within that ceiling, protected for notes and metadata | 24 MiB | 8 MiB | 24 MiB |
| Large blocks, initial / maximum | 2 / 3 | 1 / 1 | 2 / 3 |
| Live protected payloads | 4 | 2 | 4 |
| Pending lookahead descriptors without payloads | 8 | 2 | 8 |
| Initial CPU jobs | 2 | 1 | 2 |
| Initial disk reads | 2 | 1 | 2 |
| Initial HTTP data requests | 4 | 2 | 4 |

Measure the effect of the protected share on attachment admission.
Record the largest file that fits under normal admission and the largest
that succeeds alone. Compare both protocols before changing the allowance.
A successful CLI run cannot establish a safe plugin limit.

## Byte accounting

For bounded work, enforce these invariants on every transition.

```text
retained <= reserved
reserved + cached <= ceiling
noninteractive reservations <= ceiling - protected bytes
```

Retained bytes are part of a grant. Count each live allocation once, including
unused buffer capacity. Count every real copy separately. Record the peak of
the simultaneous sum. Adding independent peaks overstates usage.

Include bridge copies, HTTP bodies, framing, scratch space, worker buffers,
verification reads and retry caches. Hold each allocation until the final
consumer finishes, including late completions after cancellation. Verify
that cache eviction preserves the recovery journal.

### Exclusive admission

Test required Obsidian whole-file operations under both protocols. Keep
strict CLI budgets bounded. Distinguish a temporarily busy device from
a single file that exceeds the idle allowance.

1. Use the normal allowance when the operation fits on an idle device.
   Wait for temporary contention and recheck size and identity before I/O.
2. If one required snapshot or buffered operation exceeds its normal
   allowance even when idle, enqueue one exclusive request for the full
   estimated peak. Prefer streaming where available. Never use this for
   speculative work, unknown lengths or unsupported operations.
3. When it reaches the queue head, stop admitting new content work, evict
   idle caches and drain all active grants including zero-byte grants.
   Hold no path locks while waiting. Recheck after each cancellation or
   release. Run one file with one grant covering all overlapping stages.
4. Record the full charge and excess above the ceiling. Resume ordinary
   scheduling only after the final consumer and any cancelled host calls
   settle. Reprice changed inputs before retry. Preserve recovery state
   across restart and avoid automatic retry loops after host termination.

## Scheduling and backpressure

For each change to concurrency, check that a stalled attachment cannot
block an eligible note and that repeated edits cannot starve bulk work.
For example, stall a 36 MiB mobile transfer, queue another, then admit a
4 MiB note from the protected share. Verify that the second transfer
makes progress when the first releases its grant.

Measure CPU, disk and HTTP contention independently, including shared
worker pools and concurrent sessions. Limit lookahead to descriptors
without payloads. Never wait for more memory while holding a path lock.
Recheck ownership, source identity, session and destination on resume.

## Host capabilities

Select per operation and adapter. An unknown capability is unavailable.
Validate permission, vault containment, file identity and the active session
again on resume. A platform name or the presence of a method alone is insufficient.

| Operation | Required capability | Safe fallback |
| --- | --- | --- |
| Obsidian scan, hash, upload or local verification | [Whole-file snapshot](#obsidian-snapshots) on desktop and mobile | Try exclusive admission when eligible, otherwise preserve the edit and defer |
| CLI scan, hash or upload | Repeatable bounded reads, EOF and identity checks, live verification | Defer if the source cannot be verified |
| CLI selective reread | Exact ranges on the verified source | Repeat the bounded sequential pass |
| Download to a new path | Private staging and creation that cannot overwrite another file | Verified buffered create with normal or exclusive admission, otherwise show pending metadata |
| Replace a file | Verify the installed base and publish conditionally | Supported conditional text update or preserve both versions |
| Rename or delete | Verify ownership and unchanged bytes at the operation boundary | Preserve existing paths and defer |

### Obsidian snapshots

For plugin submission compatibility, use [Vault.readBinary(file)](../apps/obsidian-plugin/src/adapters/vault-adapter.ts)
or [DataAdapter.readBinary(path)](../apps/obsidian-plugin/src/adapters/vault-files.ts)
for local binary content on **both desktop and mobile**. Keep Node
`fs`, `node:fs` and their promise variants out of plugin code and bundled
dependencies, including dynamic imports and desktop-only branches.
Do not use absolute paths, a native bridge or a file picker to bypass the
vault API. The two platforms may differ in budget and concurrency.

Measure the full backing buffer even when a consumer holds only a slice.
A file can grow between the last stat and the read. Measure the host peak
and check that the changed snapshot cannot be published. Use the
[device test matrix](sync-mobile.md#validation) for both protocols.

## Measurements

Keep diagnostics local and opt-in. Use bounded aggregates by stage, operation
class and host capability. Exclude paths, content, digests, keys, account,
vault and entry identifiers. Missing observations stay unknown.

| Signal | What to record |
| --- | --- |
| Work | Verified bytes completed per second, disk bytes read and written, wire bytes, retries and requests |
| Contention | Queue depth, waiting time, active permits and service time per stage |
| Memory | Simultaneous charged peak, cache evictions, deferred work, sampled RSS, JS heap and ArrayBuffers where available |
| Responsiveness | Time from edit to commit acknowledgement, remote apply time, first note, p95 note latency and UI event-loop delay |

### Adaptive policy

Begin with fixed limits. Use a minimum observation window, smoothed
throughput and a cooldown. With sustained demand, increase one bottleneck's
permit count by one. Keep it only if useful throughput improves without a
note latency or UI regression. On throttling, growing queues or pressure,
reduce the affected target multiplicatively and pause speculative reads.
In Obsidian, tune the number of simultaneous whole-file reads while
keeping each snapshot fully charged. Never count a smaller processing
window as a smaller disk read.
Drain existing work before applying a lower target. Never grow beyond a
validated ceiling. Fall back to fixed limits on missing signals or instability.

## Rollout and rollback

Enable each verified host operation independently. A profile is ready when
its admission and recovery tests pass, attachments make progress under
note traffic, and device measurements explain changes in supported file
sizes, peak memory and note latency. Keep the previous safe path if a new
profile drops a working case. Follow the [v3 rollout sequence](sync-v3.md#rollout-sequence).
Retire legacy v2 budget growth only when the
[self-hosted grace period](sync-v3.md#self-hosted-upgrade-grace-period) ends.

On regression, stop new admissions on the affected path. Drain or cancel
in-flight work, reconcile uncertain commits and recover installations
before retrying. Restore the last validated fixed policy. If a host loses
a capability, defer affected work. Keep the negotiated protocol, original
operation IDs, edit bases and durable checkpoints intact. Never roll a v3
deployment back to v2 writes.

## Validation

Use deterministic fake clocks, short readers and stalled sinks for scheduling
tests. Assert byte and queue bounds after each transition. Include a dropped
future, a cancelled waiter, a late completion, a reconnect and a changed
source. Verify that all grants, locks and workers drain on shutdown.

| Workload | Evidence |
| --- | --- |
| Empty, 4 KiB, 1 MiB ± 1 byte, 8 MiB ± 1 byte and repeated inputs | Native and Wasm agree on [encoding vectors](sync-v3.md#encoding-vectors), cuts, digests, root kinds and reuse decisions. Use generated page records for multi-page cases beyond the snapshot limit. |
| 100,000 generated notes and a live edit during a slow transfer | Use a 10 GiB CLI transfer and a fitting Obsidian attachment. The note completes before the bulk transfer ends. Report p95 from individual edit timestamps. |
| Increasing generated CLI inputs at fixed concurrency | Charged buffers stay under the same ceiling. Generate large inputs incrementally. |
| Obsidian snapshots at the admission boundary | Run the [plugin checks](sync-mobile.md#validation) on desktop and mobile under both protocols. Separate normal and exclusive cases. Measure host copies, RSS and the largest admitted input separately. |
| Disk full, corrupt final tag, missing key, interrupted install and lost reply | No unauthenticated output, lost edit, duplicate commit or cursor gap. |
| Real desktop and mobile devices | Compare peaks, UI delay and energy where observable. Test background termination, fresh and occupied paths, and downloads above the local upload limit. |

Compare runs with the same workload, client, protocol and environment.
Report incomplete runs separately. Repeat the [device checks](sync-v3.md#real-device-validation)
after changing a host limit. Record the fixed baseline before enabling
adaptive tuning.
