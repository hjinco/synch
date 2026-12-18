# Sync runtime resource management

**Design and implementation plan · 2026-12-18** · Obsidian desktop, mobile and Rust CLI

Keep an edited note responsive while a large attachment is moving. On a
streaming host, increasing the file size should increase transfer time and
staging space without increasing the number of live buffers. Spend spare
capacity on independent work only while it improves useful throughput.

This plan covers [resource limits](#initial-limits), [scheduling](#scheduling-and-backpressure),
[host capabilities](#host-capabilities) and [data paths](#data-paths).
Preserve the [Synch v3](sync-v3.md) protocol, encrypted formats, durable
state and compatibility rules throughout the rollout.

## Implementation TODO

Start at the first unchecked item. Complete one item at a time and record
the test or measurement that demonstrates it. Keep unsupported device
paths disabled and record missing device evidence explicitly. See
[validation](#validation) for shared checks.

### Phase 1. Runtime foundation

Use the existing v3 paths to exercise the design **before expanding v3**.
Keep production defaults and wire behavior stable during this phase.

- [x] **F01. Measure byte admission.** [ByteBudget](../crates/sync-content/src/memory/shared.rs)
  now records opt-in peaks for simultaneous reserved plus cached bytes,
  retained bytes and queue depth, plus grants, waits, cancellations and
  evictions. [Admission tests](../crates/sync-content/src/memory/metrics_tests.rs)
  cover short peaks, cloned handles, cache pressure and cancellation under
  both policies. Verify with `cargo test --locked -p sync-content memory::`.
- [ ] **F02. Expose local measurements.** Read one shared budget's counters from
  native and Wasm test hosts. Extend the [benchmark metrics](../benchmarks/sync/src/metrics.ts)
  with optional fields. Verify identical scripted counts, isolation between
  budgets, absent values on older hosts and the [privacy rules](#measurements).
- [ ] **F03. Define the fixed policy.** Resolve [initial limits](#initial-limits)
  once in Rust from host capabilities and explicit overrides. Test a tiny
  budget, unknown memory, invalid numbers and a caller-supplied shared
  budget. Prove constructing a second consumer adds no capacity.
- [ ] **F04. Separate bounded and legacy admission.** Apply the
  [byte invariants](#byte-accounting) to each bounded grant on the shared
  ledger. Test exact fit, one byte over, contention with legacy work and
  two simultaneous growth attempts. A bounded grant can never grow on credit.
- [ ] **F05. Tie buffers to grants.** Account for owned capacity, temporary
  copies and cache transfers. Exercise worker handoff, failed allocation,
  late HTTP completion and shutdown. A cancelled consumer cannot return
  capacity while the host still holds its bytes.
- [ ] **F06. Schedule ready work.** Add fixed CPU, disk and HTTP permits
  and [priority selection](#scheduling-and-backpressure) to the Rust runtime.
  Use a deterministic executor to prove a waiting attachment cannot block a
  fitting note, sustained edits cannot starve it and cancellation frees waiters.
- [ ] **F07. Bound the pipeline.** Limit descriptors and payloads separately.
  Stall each stage, including an outgoing request. Verify upstream reads
  stop, unrelated work can drain and shutdown leaves no permits or path locks.
- [ ] **F08. Describe host capabilities.** Adapt the existing
  [source](../crates/sync-runtime/src/application/blocks/manifest/source.rs)
  and [stage](../crates/sync-runtime/src/application/blocks/manifest/stage.rs)
  ports to the [operation matrix](#host-capabilities). Test independent read,
  create, replace and move support, capability loss and unknown hosts.
- [ ] **F09. Admit small notes by size.** Implement the [bounded read](#upload)
  and account for verification and encryption. Check empty input, short
  reads, exact cut boundaries, growth and multi-cut files below 8 MiB.
  A 4 KiB note must fit within the mobile note reserve, including copies.
- [ ] **F10. Connect the scheduled drains.** Run existing direct and manifest
  operations through the scheduler under the test profiles. Measure stage
  wait and service times. Pause between blocks, run an independent note,
  then resume. Verify a stale completion cannot commit or advance a cursor.
- [ ] **F11. Prove the fixed policy end to end.** Sync a note during a
  transfer larger than the entire budget on the CLI. On Wasm, round-trip a
  fitting file and defer an oversized snapshot while the note still commits.
  Check both directions, cancellation, restart, unchanged digests and
  zero outstanding work after disposal. This is the Phase 1 exit check.

### Phase 2. Integrate v3

Extend the fixed policy across the [v3 engine](sync-v3.md#2-engine-integration).
These tasks cover client resource safety. The other v3 release checks still apply.

- [ ] **V01. Cover scans and local events.** Route watcher, offline draft,
  hashing and reconciliation reads through the same admission policy.
  Test a growing queued file, an interrupted scan and an offline restart
  with pending edits. An incomplete listing must never cause a deletion.
- [ ] **V02. Add qualified desktop reads.** Enable bounded sequential and
  range reads on supported local adapters. Test vault boundaries, symlink
  escape, open-handle replacement, truncation and fallback on other adapters.
- [ ] **V03. Stream upload planning.** Bound the partition window, prior
  pages and scratch index. Compare CLI and Wasm plans on the same base with
  more than four pages, repeated blocks and a changed source between passes.
- [ ] **V04. Schedule journaled uploads.** Admit missing blocks only after
  the [declaration journal](sync-v3.md#client-declaration-journal) is durable.
  Stall a PUT, evict retry bytes and lose a commit reply. Check exact replay
  or safe reconciliation and note progress between blocks.
- [ ] **V05. Stream downloads into private staging.** Bound repeated-ID
  checks, verify in order and reserve disk separately. Test generated input
  larger than the budget, corrupt pages, lease expiry, cancellation and
  disk exhaustion. No partial file may appear in the vault.
- [ ] **V06. Protect installation and moves.** Extend live verification
  beyond the buffered limit where safe. Race creation, replacement, rename
  and deletion against an external save. Recover interrupted operations
  without overwriting edits or advancing across an unresolved sequence.
- [ ] **V07. Bound legacy reads before enabling v3 writes.** Implement
  [legacy reads](#legacy-reads) for current and historical objects. Run
  existing vectors, corrupt the final tag, interrupt verification and
  check that previews and merges receive no unauthenticated bytes.
- [ ] **V08. Cover remaining consumers.** Audit history, preview, merge,
  configuration, conflict copies and journal replay. Exercise each with
  insufficient capacity and restart. Keep both versions and the original
  edit base when a merge cannot finish.
- [ ] **V09. Validate host profiles.** Run the [device checks](#validation)
  for CLI, desktop and [plugin-only mobile](sync-v3.md#11-plugin-only-mobile-support).
  Record the supported operations, measured peaks and largest safe snapshot
  per profile. Compare pending files and note latency with the current client
  before switching defaults. Exercise [rollback](#rollout-and-rollback)
  with a pending edit and an interrupted installation.

### Phase 3. Tune from measurements

Start after the fixed v3 paths work. Keep each optimization independently
reversible. These experiments do not gate the first v3 release.

- [ ] **A01. Tune transport concurrency.** Implement the [feedback loop](#adaptive-policy)
  for HTTP first. Replay latency jumps, bandwidth drops, throttling and
  recovery. Compare useful throughput and note latency with fixed limits.
- [ ] **A02. Tune local work.** Adjust CPU permits, then disk concurrency
  and read-ahead independently. Test slow storage, busy workers and an
  unresponsive UI. Verify unchanged cuts and fewer wasted reads.
- [ ] **A03. Respond to device pressure.** Lower working targets on memory,
  battery or thermal signals where available. Test missing signals, pause,
  background termination and recovery without invalidating active grants.
- [ ] **A04. Evaluate small request batches.** Follow the
  [batching proposal](sync-batching.md). Measure PUT and GET separately.
  Test priority bypass, partial replies and fallback to individual requests.
- [ ] **A05. Evaluate selective I/O.** Measure [selective upload reads and
  local download reuse](sync-block-reuse.md) independently. Verify source
  replacement falls back safely and report disk and network savings separately.
- [ ] **A06. Evaluate download resume.** Apply the [verified prefix rules](sync-download-resume.md).
  Compare bytes reread and downloaded after interruption. A replaced stage
  must never be trusted.

## Current implementation

Baseline at `21494f11`. The proposed profiles below have not shipped.

| Component | Existing behavior | Change needed |
| --- | --- | --- |
| [Device policy](../crates/sync-content/src/memory.rs) | [Obsidian](../apps/obsidian-plugin/src/adapters/device-memory.ts) uses 20% of total RAM up to 512 MiB on desktop and 10% up to 128 MiB on mobile. Unknown RAM uses the cap. The [CLI](../crates/sync-native/src/session.rs) defaults to 512 MiB. | Separate a safe ceiling from current concurrency targets. |
| [Shared admission](../crates/sync-content/src/memory/admission.rs) | FIFO reservations, cache eviction, legacy exclusive requests and post-allocation growth. Strict [growth and restart](../crates/sync-content/src/memory/bounded_tests.rs) already exist for bounded budgets. | Make bounded grants enforceable alongside legacy callers and select ready work before it queues. |
| [Block admission](../crates/sync-runtime/src/application/blocks.rs) | One 36 MiB reservation on native. [Wasm uploads](../crates/sync-runtime-wasm/src/blocks.rs) add twice the file length. Buffered installs are limited to 8 MiB with additional destination checks. | Price small jobs by live buffers and stream when the host can enforce bounds. |
| [Scheduled uploads](../crates/sync-runtime/src/application/blocks/queue/push.rs) and [downloads](../crates/sync-runtime/src/application/blocks/queue/pull.rs) | Each loop awaits an entry. The [hash pool](../packages/sync-runtime/src/content/worker-pool.ts) has its own limit. | Yield at safe boundaries so a long transfer cannot monopolize a drain. |

## Runtime ownership

Keep resource selection in Rust. Extend [LiveSession](../crates/sync-runtime/src/application/resources.rs)
and the shared content budget. Callers sharing a budget must share its admission
queue and limits. Keep cancellation and cryptographic state scoped to the
owning session. Native and Wasm hosts execute I/O, crypto and worker jobs,
advertise capabilities and return observations.

```text
events, scans, push, pull, history, recovery
                  |
         ready work by priority       descriptors only
                  |
       admission and stage permits    bytes + CPU + disk + HTTP
             /               \
   read -> hash -> seal      fetch -> verify -> stage
             |                         |
            send                 conditional install
             \                         /
          journal, commit and checkpoint rules
```

The diagram shows resource use. Journal writes also precede dispatch.
Keep the [coordinator](../crates/sync-runtime/src/coordinator.rs) responsible
for path and entry ownership. Resource admission grants no authority to
read, publish, overwrite, advance a cursor or reuse a key.

## Initial limits

Use these as fixed **test profiles** first. A lower host or caller limit wins.
The memory ceiling covers all simultaneous client content work in a shared
runtime, including both transfer directions. Process RSS is measured separately.

| Resource | Desktop and CLI | Mobile |
| --- | ---: | ---: |
| Shared byte ceiling | 160 MiB | 64 MiB |
| Within that ceiling, protected for notes and metadata | 24 MiB | 8 MiB |
| Large blocks, initial / maximum | 2 / 3 | 1 / 1 |
| Pending lookahead descriptors without payloads | 8 | 2 |
| Initial CPU jobs | 2 | 1 |
| Initial disk reads | 2 | 1 |
| Initial HTTP data requests | 4 | 2 |

Start with one ordered writer per destination. CPU jobs include hashing,
partitioning and crypto across workers. Reduce counts to host capacity.
A count is an upper bound, never a promise of available bytes. Reject
invalid overrides and defer an impossible operation before reading.

**Snapshot compatibility matters.** With the current estimate, a desktop
attachment can use at most `(160 − 24 − 36) / 2 = 50 MiB` in the test profile.
Mobile gives `(64 − 8 − 36) / 2 = 10 MiB`. At today's default ceilings those
limits are 238 and 46 MiB without a reserve. Do not silently lower working
upload limits by changing constants. Qualify a streaming path or retain
the existing snapshot profile until the impact is measured and reviewed.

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

1. Price a stage's maximum simultaneous inputs, outputs, scratch and copies.
   Include JS and Wasm bridges, worker transfers, HTTP bodies, framing,
   verification reads, scratch database caches and retry buffers. Check
   integer bounds and overflow before crossing a host boundary.
2. Acquire capacity before allocation and before path locks. Transfer the
   grant with a buffer between stages. A queued body stays charged. Release
   plaintext and scratch after encryption and return the last grant only
   after its final consumer finishes, including late completions on abort.
3. Reuse bounded buffers within an operation. Charge idle pooled capacity
   until reclaimed. Never share plaintext between vaults or retain it for
   retry. Evict idle capacity and [cached ciphertext](../crates/sync-content/src/memory/cache.rs)
   before delaying work. Keep the [8 MiB retry cap](../crates/sync-runtime/src/memory.rs)
   inside the ceiling. Dropping ciphertext must preserve recovery metadata.
4. If growth cannot succeed immediately, drop provisional buffers, release
   the grant and requeue from a verified boundary. Use
   [grow_or_restart](../crates/sync-content/src/memory/shared.rs) where the
   reader can restart. Reserve the entire next step up front otherwise.
   For unknown lengths, bound every read. A whole-buffer fallback also
   requires an enforceable upper bound on the complete operation.

The current `request_bounded` checks request size. On a whole-file budget it
still returns a grant with legacy retention behavior. Record the policy
on each grant. During the [v2 grace period](sync-v3.md#self-hosted-upgrade-grace-period)
keep the existing whole-file policy for eligible v2 sessions. When a shared
budget changes mode, stop admissions, drain active grants and recheck queued
work before allowing bounded operations. Report legacy overages separately.
Never grant a v3 operation the oversized exception. Keep old journals
readable across cutover.

## Scheduling and backpressure

Queue a descriptor with cost, stage, priority, age and operation generation.
Keep payloads out of lookahead. Select eligible work before submitting a
byte request. Give the scheduler a nonblocking way to acquire capacity so
an unfit attachment cannot block the protected reserve in a second FIFO.

| Order at equal age | Work |
| --- | --- |
| P0 | Active note edit or explicit user action |
| P1 | Other notes and metadata |
| P2 | Ordinary attachments |
| P3 | Multi-block bulk transfers |
| P4 | Background traversal and verification |

Use weighted fair scheduling with aging and FIFO ties. Eligibility for
protected bytes depends on payload size and purpose, independently of
priority. For an aging bulk request that fits within the bulk allowance,
hold back new work using that allowance until the request can start.
Keep the protected share available. When multiple HTTP slots exist,
leave one available for notes and control traffic under bulk load. With a
single slot, reconsider ready work at the next bounded completion.

For example, on mobile a 36 MiB upload can run while another waits.
Admit a ready 4 MiB note operation from the protected share even if the
second upload arrived first. Once the first block releases, give the
waiting upload its turn. Exercise this order with a stalled transport.

Acquire a stage's permits together or leave the job ready. Release CPU and
disk permits before waiting on the network. Bound ready bodies by both count
and bytes, including room to send the next body. When the sink stalls, stop
producing bodies, then stop reading. Keep cancellation, lease renewal and
cleanup runnable under load. Preserve an in-flight grant until I/O settles.

Yield between blocks or bounded scan batches. Never wait for more byte
capacity while holding path locks. Recheck the session, source, entry base,
keys and destination after reacquiring ownership. Discard stale completions.
Independent entries can progress, but only the [durable cursor rules](sync-v3.md#10-scaling-metadata-independently-of-bytes)
can close gaps. Keep individual HTTP requests and sequential transfer order
within each manifest for the first release.

## Host capabilities

Select per operation and adapter. An unknown capability is unavailable.
Validate permission, vault containment, file identity and the active session
again on resume. A platform name or the presence of a method alone is insufficient.

| Operation | Required capability | Safe fallback |
| --- | --- | --- |
| Scan, hash or upload | Repeatable bounded reads, EOF and identity checks, live verification | Eligible [Obsidian snapshot](#obsidian-snapshots), otherwise retain the edit |
| Reread selected ranges | Exact ranges on the verified source | Repeat the bounded sequential pass |
| Download to a new path | Private staging and creation that cannot overwrite another file | Verified buffered create if it fits, otherwise show pending metadata |
| Replace a file | Verify the installed base and publish conditionally | Supported conditional text update or preserve both versions |
| Rename or delete | Verify ownership and unchanged bytes at the operation boundary | Preserve existing paths and defer |

Use the [native source](../crates/sync-native/src/vault/source.rs) and
[private staging](../crates/sync-native/src/vault/staging.rs) as references.
Keep native imports out of mobile bundles. Test each desktop adapter and each
mobile OS, WebView and Obsidian version separately. A future
[mobile file picker](sync-mobile.md) can supply a source only after identity checks.

### Obsidian snapshots

The [current reader](../packages/sync-runtime/src/host/files.ts) checks size
and timestamps around a whole-file read. A file can grow between stat and
`readBinary`. Slicing the result cannot bound that allocation. Keep this
compatibility path explicit, account for the full snapshot and bridge copy,
measure actual peaks and repeat live verification. If preflight fails, do
not read. If the source changes, discard the result and reconcile the edit.
Where a hard read limit is required, use a qualified bounded source or defer.

Defer only the affected operation. Distinguish temporary contention from
unsupported I/O, budget, disk space, server quota, stale edits and missing
keys. Retry when the relevant condition changes. Never treat an unreadable
or uninstalled file as deleted.

## Data paths

### Upload

Start with a charged window of up to 1 MiB plus one EOF probe byte on
[streaming sources](../crates/sync-content/src/stream.rs). Short reads
do not prove EOF. With verified EOF at or below the minimum cut, emit a
direct block, including authenticated empty input. Otherwise feed every
byte, including the probe, through the [same partitioner](../crates/sync-content/src/v3/partition.rs).
Count any read-ahead and the reusable 8 MiB window. Even a file under
8 MiB can require a manifest.

Compute file and block digests during planning. Bound the page index and
spill planning records to private scratch when needed. Persist the
[v3 intent and plan](sync-v3.md#2-engine-integration) at their required
boundaries. Read and verify missing ranges before encryption. Release the
snapshot before live verification where possible. Revalidate before commit.
Network speed must never affect cuts, IDs, key scope or [retry rules](sync-v3.md#upload-retry-and-commit).

### Download

Authenticate the revision. For manifests, verify page membership and keep
the read lease valid through verification. Hash and append each verified
occurrence in order, then release the block. Bound repeated-ID checks
across pages. Reserve disk for staging, installation and backups, including
across volumes. Verify final length and
digest before [conditional publication](sync-v3.md#interruption-and-installation).
Keep plaintext out of sync databases and retry queues. On interruption,
clean up only operation-owned staging and restart the transfer from the
beginning. Recover any started installation through its journal first.

### Legacy reads

The [v2 estimates](../crates/sync-content/src/blob/size.rs) reserve plaintext
plus three encrypted lengths for upload and three envelope lengths for
download. Provide bounded desktop and CLI reads of existing `whole` objects
before enabling v3 writes. Stream the original envelope through incremental
GCM verification into private staging. Withhold all output from the vault,
previews and merges until the final tag and any available file digest verify.
Discard unauthenticated output on failure or interruption. A host lacking
this path may use the existing decoder only if the complete operation fits
and the input length is enforceable. Otherwise defer and continue other work.

## Measurements

Keep diagnostics local and opt-in. Use bounded aggregates by stage, operation
class and host capability. Exclude paths, content, digests, keys, account,
vault and entry identifiers. Missing observations stay unknown.

Call `ByteBudget::enable_metrics()` before the workload and read `metrics()`
from any clone, even after cancellation. The first call seeds peaks from
current usage. Counters start at zero and subsequent calls do not reset them.
Peaks reflect ledger transitions between samples. For example, caching
6 bytes and then admitting 8 bytes into a 10-byte budget evicts the cache
entry. The peak is 8 bytes. Counting the two maxima separately would give
14. A grant shared by two handles counts once, and a queued request that
is dropped before admission counts as one wait and one cancellation.
Only removals under cache or budget pressure count as evictions.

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
Drain existing work before applying a lower target. Never grow beyond a
validated ceiling. Fall back to fixed limits on missing signals or instability.

## Rollout and rollback

Test Phase 1 in isolated vaults with an explicit profile. For Phase 2,
enable each verified host operation independently. A profile is ready when
its admission and recovery tests pass, attachments make progress under
note traffic, and device measurements explain any change in supported file
sizes, peak memory or note latency. Keep the previous safe path if a new
profile drops a working case. Apply the [v3 rollout rules](sync-v3.md#rollout-sequence)
before enabling production writes.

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
| Empty, 4 KiB, 1 MiB ± 1 byte, 8 MiB ± 1 byte, repeated and multi-page inputs | Native and Wasm agree on [encoding vectors](sync-v3.md#encoding-vectors), cuts, digests, root kinds and reuse decisions. |
| 100,000 generated notes and a live edit during a slow 10 GiB transfer | The note completes before the bulk transfer ends. Both progress under continuous load. Report p95 from individual edit timestamps. |
| Increasing generated file sizes at fixed concurrency | Charged buffers stay under the same ceiling. Measure scratch, RSS and host copies separately. Generate large inputs incrementally. |
| Disk full, corrupt final tag, missing key, interrupted install and lost reply | No unauthenticated output, lost edit, duplicate commit or cursor gap. |
| Real desktop and mobile devices | Compare peaks, UI delay and energy where observable. Test background termination, fresh and occupied paths, and downloads above the local upload limit. |

Use [repository build instructions](../CONTRIBUTING.md#build-the-sync-runtime)
and relevant Rust and pnpm tests for each change. Extend the existing
[scenarios](../benchmarks/sync/src/profiles.ts) where coverage is missing.
The [runner](../benchmarks/sync/src/cli.ts) currently supports native smoke
scenarios only. Node/Wasm samples do not establish mobile safety.
Follow [AGENTS.md](../AGENTS.md) for when to run a sync benchmark. Compare
the same workload, client, protocol and environment, and report incomplete
runs separately. Record the fixed baseline before enabling adaptive tuning.
