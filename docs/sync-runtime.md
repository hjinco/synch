# Sync runtime resource management

**Design and implementation plan · 2026-12-18** · Obsidian desktop, mobile and Rust CLI

Keep an edited note responsive while a large attachment is moving.
**Obsidian desktop and mobile both read local binary files with
`readBinary()` in v2 and v3.** Budget for the entire file on both platforms.
The Rust CLI can stream local files with a fixed number of live buffers.
Spend spare capacity on independent work only while it improves useful throughput.

This plan covers [resource limits](#initial-limits), [scheduling](#scheduling-and-backpressure),
[host capabilities](#host-capabilities) and [data paths](#data-paths).
Preserve the [Synch v3](sync-v3.md) protocol, encrypted formats, durable
state and compatibility rules throughout the rollout.

## Implementation TODO

Start at the first unchecked item whose prerequisites are met. Complete
one item at a time and record the test or measurement that demonstrates
it. Keep unsupported device
paths disabled and record missing device evidence explicitly. See
[validation](#validation) for shared checks.

### Phase 1. Runtime foundation

Use the existing v3 paths to exercise the design **before expanding v3**.
Keep production defaults and wire behavior stable during this phase.

- [x] **F01. Measure byte admission.** [ByteBudget](../crates/sync-resources/src/memory/shared.rs)
  now records opt-in peaks for simultaneous reserved plus cached bytes,
  retained bytes and queue depth, plus grants, waits, cancellations and
  evictions. [Admission tests](../crates/sync-resources/src/memory/metrics_tests.rs)
  cover short peaks, cloned handles, cache pressure and cancellation under
  both policies. Verify with `cargo nextest run --locked -p sync-resources memory::`.
- [x] **F02. Expose local measurements.** The [native](../crates/sync-native/src/session/metrics_tests.rs)
  and [Wasm](../packages/sync-runtime/tests/wasm/admission.test.ts) tests
  match the [same counters and peaks](../packages/sync-runtime/tests/fixtures/admission.json)
  and verify budget isolation. [Benchmark tests](../benchmarks/sync/src/metrics.test.ts)
  cover missing transfer measurements and [privacy](#measurements).
- [x] **F03. Define the fixed policy.** Rust resolves the [initial limits](#initial-limits)
  once per shared budget. [Policy tests](../crates/sync-resources/src/memory/fixed_tests.rs)
  cover small budgets, unknown RAM, invalid caps and precedence.
  [Native](../crates/sync-native/src/session/metrics_tests.rs) and
  [Wasm](../packages/sync-runtime/tests/wasm/fixed-budget.test.ts) open
  a second session at full capacity and verify it waits for the first.
- [x] **F04. Separate read strategy from admission policy.** Each grant
  keeps its [byte limits](#byte-accounting) across clones and restarts.
  [Admission tests](../crates/sync-resources/src/memory/bounded_tests.rs)
  cover v2 contention, cancellation, protected capacity and simultaneous
  growth. [Uploads](../crates/sync-runtime/src/application/blocks/tests.rs)
  and [Wasm reads](../packages/sync-runtime/tests/host/content/bytes-in-flight.test.ts)
  exercise exact fits and reject requests one byte over the limit.
- [x] **F05. Tie buffers to grants.** [Buffer tests](../crates/sync-resources/src/memory/buffer_tests.rs)
  cover spare capacity, copies, allocation failure, late results and cache
  ownership. [Worker handoff](../packages/sync-runtime/tests/host/content/worker-pool.test.ts),
  [queued transfers](../crates/sync-resources/src/transfer/driver/tests.rs),
  [cancelled PUTs](../crates/sync-runtime/src/application/blocks/tests.rs)
  and [native HTTP bodies](../crates/sync-native/src/access.rs) exercise
  cancellation and shutdown while the host still owns bytes.
- [x] **F06. Schedule ready work.** Fixed profiles share [priority selection](#scheduling-and-backpressure)
  and CPU, disk and HTTP permits. [Deterministic tests](../crates/sync-resources/tests/stages/main.rs)
  cover stalled transfers, sustained edits, late workers and cancellation.
  [Fairness tests](../crates/sync-resources/tests/stages/fairness.rs) alternate
  resource pressure. [Native sessions](../crates/sync-native/src/session/metrics_tests.rs)
  share capacity and cancel independently. Run `cargo nextest run --locked -p sync-resources --test stages`.
  The [resource crate](../crates/sync-resources/src/lib.rs) now owns admission,
  buffers, scheduling and transfer concurrency. Run
  `cargo nextest run --locked -p sync-resources` independently and
  `cargo nextest run --locked -p sync-content --test transfer` for the v2 boundary.
- [x] **F07. Bound the pipeline.** The [pipeline](../crates/sync-resources/src/memory/pipeline.rs)
  limits waiting descriptors and live payloads separately across sessions.
  [Stage tests](../crates/sync-resources/tests/stages/pipeline.rs) stall reads,
  hashing and outgoing requests. [Regression tests](../crates/sync-resources/tests/stages/pipeline/regressions.rs)
  cover fairness, late completion and cancellation during resource release.
  [Coordinator tests](../crates/sync-runtime/src/coordinator/tests.rs) verify
  shutdown releases both active and queued path locks.
- [x] **F08. Describe host capabilities.** The
  [source](../crates/sync-runtime/src/application/blocks/manifest/source.rs)
  and [stage](../crates/sync-runtime/src/application/blocks/manifest/stage.rs)
  ports declare [per-operation capabilities](#host-capabilities).
  [Plugin tests](../apps/obsidian-plugin/src/adapters/vault-capabilities.test.ts)
  exercise both profiles with the same snapshot reader.
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/capabilities.rs)
  and [scheduled changes](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cover independent writes, lost capabilities and replay.
- [x] **F09. Admit small notes by size.** Fixed profiles use
  [upload costs](../crates/sync-runtime/src/application/blocks/pricing.rs)
  for snapshots and streaming reads. [Admission tests](../crates/sync-runtime/src/application/blocks/tests/pricing.rs)
  commit empty and 4 KiB notes while the mobile bulk allowance is full.
  [CLI tests](../crates/sync-native/src/session/manifest/windows.rs) cover
  short reads, EOF, growth and a second cut below 8 MiB. A
  [scheduled scan](../crates/sync-runtime/src/application/blocks/tests/scheduled.rs)
  recovers a larger save during commit. Device measurements remain open.
- [x] **F10. Connect the scheduled drains.** Fixed profiles run direct
  and manifest transfers through [resource stages](../crates/sync-runtime/src/application/blocks/stages.rs).
  [Drain tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/pipeline.rs)
  exercise a note between two blocks in each direction, [stage timings](#measurements),
  lease renewal, soft stops and cancellation. A stale PUT cannot dispatch a
  commit. An interrupted pull cannot advance its cursor.
- [x] **F11. Prove the fixed policy end to end.** The [Phase 1 exit check](#phase-1-exit-check)
  covers both directions, cancellation, restart, digests and disposal on a
  local server. A CLI note completes during a transfer larger than its
  budget. Wasm round-trips a note, a manifest and an attachment that
  requires exclusive upload admission.

### Phase 2. Integrate v3

Extend the fixed policy across the [v3 engine](sync-v3.md#2-engine-integration).
These tasks cover client resource safety. The other v3 release checks still apply.

- [x] **V01. Cover scans and local events.** Fixed profiles schedule
  [local work](#scans-and-local-events) on the transfer budget.
  [Native tests](../crates/sync-native/src/session/metrics_tests.rs) check
  the digest window and cancellation. [Wasm tests](../tests/sync-e2e/fixed/transfers.test.ts)
  cover a growing queued file, an interrupted listing, a late watcher
  result and an offline restart with a pending edit.
- [x] **V02. Verify Obsidian snapshots on both platforms.** The
  [shared suite](../tests/sync-e2e/harness/obsidian.ts) exercises the
  [same reader](#obsidian-snapshots) for v2 and v3 on simulated desktop
  and mobile hosts. It checks zero reads on failed preflight, one read per
  snapshot, fresh live verification, concurrent edits and cancellation.
  See [automated checks](sync-mobile.md#automated-snapshot-checks) and
  [device checks](sync-mobile.md#validation) for V09.
- [x] **V03. Bound upload planning.** The [shared planner](../crates/sync-content/src/v3/plan/scan.rs)
  uses a single partition window. [Obsidian](../crates/sync-runtime/src/application/blocks/manifest/source.rs)
  and the [CLI](../crates/sync-native/src/session/manifest.rs) limit prior
  metadata in memory. The [common fixture](../crates/sync-content/tests/support/prior.rs)
  checks the cuts, repeated IDs and digest after replacing a large base.
  Both hosts reject a changed source between passes.
- [x] **V04. Schedule journaled uploads.** The [declaration journal](sync-v3.md#client-declaration-journal)
  precedes dispatch. [Recovery tests](../crates/sync-runtime/src/application/blocks/tests/manifests/journal.rs)
  cover lost replies, eviction, restarts and edits. [Queue tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/pipeline.rs)
  check note progress between blocks and when journal space runs out.
  [Wasm and CLI tests](../tests/sync-e2e/fixed/transfers.test.ts) exercise
  interrupted transfers against the server.
- [x] **V05. Stream downloads into private staging.** The [CLI stage](../crates/sync-native/src/session/blocks/download.rs)
  keeps a private file and a bounded index under a separate [disk budget](../crates/sync-resources/src/disk.rs).
  [Manifest tests](../crates/sync-runtime/src/application/blocks/tests/manifests.rs)
  cover corrupt pages, repeated blocks, lease expiry and cancellation.
  [CLI and Wasm tests](../tests/sync-e2e/fixed/transfers.test.ts) check a
  48 MiB download under a 44 MiB CLI budget, three disk failures and the
  [buffered fallback](#download). No partial download reaches publication.
- [x] **V06. Protect installation and moves.** [Admission tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cover small updates to oversized files and conflict copies that cannot fit.
  [Obsidian tests](../apps/obsidian-plugin/src/adapters/verified-move.test.ts)
  race saves against moves and deletions. [Wasm tests](../tests/sync-e2e/fixed/transfers.test.ts)
  check installation, interrupted copies and the first unresolved sequence.
  [CLI recovery](../crates/sync-native/src/vault/staging/recovery.rs) checks
  file identity and contents before removing an interrupted installation copy.
- [x] **V07. Authenticate legacy downloads.** The [shared reader](../crates/sync-runtime/src/application/blocks/legacy.rs)
  authenticates current and retained revisions before installation or
  consumption. The [CLI](../crates/sync-native/src/session/blocks/download/legacy.rs)
  uses 256 KiB windows and private staging. The plugin checks the buffered
  response against the admitted length before decryption.
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/legacy.rs)
  cover missing digests, damaged tags, retained reads and v2 bases.
  [Both servers](../apps/api/test/helpers/v3-transfer-checks.ts) serve
  the exact requested revision. [Fixed tests](../tests/sync-e2e/fixed/transfers.test.ts)
  cover genuine v2 uploads, cancellation during GET and WebCrypto, and retry.
- [x] **V07.1. Admit one oversized operation.** The shared budget supports
  [exclusive admission](#exclusive-admission) for prepriced whole files.
  [Scheduler tests](../crates/sync-resources/tests/stages/exclusive.rs)
  cover both queues, watcher and pipeline progress, cancellation, late
  completions, session restart and separate overage peaks.
- [x] **V07.2. Price whole-file installation and verification.** Obsidian
  [prices downloads by phase](#download) for both original v2 envelopes
  and v3 blocks. [Manifest tests](../crates/sync-runtime/src/application/blocks/tests/manifests.rs)
  cover 8 MiB ± 1 byte, cancellation and restart. [Wasm tests](../tests/sync-e2e/fixed/transfers.test.ts)
  exercise a 48 MiB download, a 1-byte update over a 10 MiB note,
  allocation failure and recovery with a newer revision.
- [x] **V07.3. Cover subsequent local operations.** [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  round-trip a 10 MiB file after restart on v2 and v3. They cover discovery,
  hashing, upload, watcher edits, replacement, rename and deletion.
  A v3 move interrupted after publication keeps the cursor at the first
  gap until restart verifies the capture and destination. An edit made
  during commit remains available for the next upload.
- [x] **V08. Cover remaining consumers.** [History and merges](#history-and-merges)
  use verified reads. [Conflict tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cover corruption and restart with pending edits and deletions.
  [Settings](../crates/sync-runtime/src/operations/tests/config_restore.rs)
  and [recovery](../apps/obsidian-plugin/src/adapters/replacements/replacements.test.ts)
  recheck local state after admission.
- [ ] **V09. Validate host profiles (deferred until v3 is feature complete).**
  Continue [v3 implementation](sync-v3.md#2-engine-integration) now.
  Before release or any change to production defaults, run the
  [device checks](#validation) for CLI, desktop and
  [plugin-only mobile](sync-v3.md#11-plugin-only-mobile-support).
  Record the supported operations, measured peaks and largest safe snapshot
  per profile. Compare pending files and note latency with the current client.
  Exercise [rollback](#rollout-and-rollback)
  with a pending edit and an interrupted installation.

### Phase 3. Tune from measurements

Start after the fixed v3 paths work. Keep each optimization independently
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

## Current implementation

Production defaults follow the baseline at `21494f11`. Fixed profiles remain opt-in.

| Component | Existing behavior | Change needed |
| --- | --- | --- |
| [Device policy](../crates/sync-resources/src/memory.rs) | [Obsidian](../apps/obsidian-plugin/src/adapters/device-memory.ts) uses 20% of total RAM up to 512 MiB on desktop and 10% up to 128 MiB on mobile. Unknown RAM uses the cap. The [CLI](../crates/sync-native/src/session.rs) defaults to 512 MiB. | Separate a safe ceiling from current concurrency targets. |
| [Shared admission](../crates/sync-resources/src/memory/admission.rs) | Production FIFO, cache eviction and v2 compatibility. Fixed profiles share stage permits, lookahead and payload limits on the byte ledger. | Measure [local work](#scans-and-local-events) on both Obsidian platforms in V09. |
| [Block admission](../crates/sync-runtime/src/application/blocks.rs) | Production reserves 36 MiB per block operation. [Wasm uploads](../crates/sync-runtime-wasm/src/blocks.rs) add twice the file length. Fixed profiles use [size-based upload costs](#byte-accounting). | Measure the [buffered installation allowance](#download) on both Obsidian platforms in V09. |
| [Scheduled uploads](../crates/sync-runtime/src/application/blocks/queue/push.rs) and [downloads](../crates/sync-runtime/src/application/blocks/queue/pull.rs) | Fixed profiles overlap independent entries within a bounded window and yield between blocks. Production drains remain serial. | Measure contention on devices. The [hash pool](../packages/sync-runtime/src/content/worker-pool.ts) still has its own limit. |

## Runtime ownership

[sync-resources](../crates/sync-resources/Cargo.toml) depends on
[sync-platform](../crates/sync-platform/src/lib.rs) for host primitives.
Content, runtime and both host crates can use it directly. Keep dependencies
on protocol formats, session state and concrete host implementations out
of the resource crate.

| Owner | Responsibility |
| --- | --- |
| [sync-resources](../crates/sync-resources/src/lib.rs) | Resolve profiles, grant bytes and stage permits, track buffers and metrics, evict cached ciphertext and control transfer concurrency. |
| [sync-content](../crates/sync-content/src/lib.rs) | Authenticate, partition and verify content. Interpret [v2 upload responses](../crates/sync-content/src/transfer/v2.rs) before reporting a transfer outcome. |
| [sync-runtime](../crates/sync-runtime/src/application/resources.rs) | Price each operation using its content format and host capabilities. Assign priority and purpose, own session cancellation, set the retry cache cap and coordinate durable writes. |
| Native and Wasm hosts | Execute file, network, worker and crypto operations. Carry holds until completion and report outcomes. |

Callers sharing a byte budget share its admission queue and fixed stage
limits. Each [LiveSession](../crates/sync-runtime/src/application/resources.rs)
owns its cancellation generation and a [transfer driver](../crates/sync-resources/src/transfer/driver.rs).
The existing [adaptive limits](../crates/sync-resources/src/transfer.rs)
still apply separately to each driver's upload and download queues.
Keep cryptographic state scoped to its owning session.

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

[Fixed profiles](../crates/sync-resources/src/memory/fixed.rs) are opt-in.
Native tests pass a `ByteBudget::fixed` handle to `Run::open_with_budget`.
Wasm tests call `createFixedBudget` from `@synch/sync-runtime/testing` and
pass the result as `byteBudget` to each content runtime. Both paths use
the existing bounded queue. Closing a session leaves the shared budget
available to other consumers. Production still uses the original defaults.

At creation, Rust takes the lowest of the profile, host and caller caps
for each resource. The byte ceiling also respects the device RAM share
(10% on mobile, 20% elsewhere). Missing or invalid RAM leaves the profile
cap in place. Explicit caps must be positive safe integers. The initial
block count cannot exceed the resolved maximum. Protected bytes can fill
a tiny budget but cannot exceed it. A Wasm borrower specifying a lower
byte cap must use a budget created with that cap. Attaching it to a larger
fixed budget fails without changing the queue.

The fixed scheduler shares byte and stage limits across sessions.
Production budgets retain FIFO admission. The pipeline uses the initial
block count for bulk payloads and the resolved HTTP request count for
protected payloads, including empty notes. Only the HTTP stage occupies
an HTTP permit. The v3 transfer loops share this pipeline on fixed profiles.
Start with one ordered writer per destination. CPU jobs include hashing,
partitioning and crypto across workers. Reduce counts to host capacity.
A count is an upper bound, never a promise of available bytes. Reject
invalid overrides. Check [exclusive eligibility](#exclusive-admission)
before deferring an operation that cannot fit.

**Snapshot compatibility matters.** With the current v3 estimate, a desktop
attachment can use at most `(160 − 24 − 36) / 2 = 50 MiB` in the test profile.
Mobile gives `(64 − 8 − 36) / 2 = 10 MiB`. At today's default ceilings those
limits are 238 and 46 MiB without a reserve. Do not silently lower working
upload limits by changing constants. Keep production defaults until tests
on both plugin platforms show how many files would be deferred under each
protocol. Reduce overlapping copies and tune concurrency before lowering
the snapshot allowance. The CLI profile cannot establish a safe plugin limit.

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
   retry. Evict idle capacity and [cached ciphertext](../crates/sync-resources/src/memory/cache.rs)
   before delaying work. Keep the [8 MiB retry cap](../crates/sync-runtime/src/memory.rs)
   inside the ceiling. Dropping ciphertext must preserve recovery metadata.
4. If growth cannot succeed immediately, drop provisional buffers, release
   the grant and requeue from a verified boundary. Use
   [grow_or_restart](../crates/sync-resources/src/memory/shared.rs) where the
   reader can restart. Reserve the entire next step up front otherwise.
   For unknown lengths, bound every read. A whole-buffer fallback also
   requires an enforceable upper bound on the complete operation.

[Admission](../crates/sync-resources/src/memory/admission.rs) records the
policy on each request and grant. A bounded reader must reserve growth
before retaining more bytes, including on a budget shared with v2.
`request_bounded` can use the full ceiling. `request_bulk` also checks the
combined bulk allowance. On fixed profiles, `request_for` uses the same
purpose and size rules as the stage scheduler. A fitting Markdown upload
or Wasm snapshot hash can draw on protected bytes. A direct Markdown
download up to 1 MiB can also qualify when it creates a new entry. Charge
full buffer copies and recheck that the entry is still absent under the
path lock. Never use this smaller grant to verify an existing destination.
Attachments, oversized notes, replacements and unclassified v2 work use
bulk admission. Standalone
file hashing uses a bounded grant and rejects a larger result before hashing it.

The [fixed v3 upload estimate](../crates/sync-runtime/src/application/blocks/pricing.rs)
reserves the largest simultaneous cost across planning, transfer and
verification. Allow four framed block buffers for plaintext, encryption
and transport. Keep the existing scratch allowance for crypto and a
previous manifest’s index, even if the new file is tiny. The block cost
stops growing at 8 MiB of plaintext. Obsidian also charges two complete
file buffers during planning and transfer. A 4 KiB note therefore reserves
4 MiB + 24 KiB on Obsidian and 4 MiB + 16 KiB on the CLI.

Release the upload snapshot before reading the live file again. Before
commit, require the queued digest and length. After acceptance, allow a
fresh snapshot up to the greater of 4 KiB and the committed length, capped
by the reader’s limit. If a save exceeds that allowance, preserve it for
the next scan. Never wait for a larger grant while holding the path lock.

### Exclusive admission

The shared budget supports required Obsidian whole-file operations across
protocols. This includes scans, watcher events, uploads, verification,
ordinary v2 pulls with known sizes and v3 downloads of both root formats.
Use [`ByteBudget::request_whole_file`](../crates/sync-resources/src/memory/shared.rs)
for byte-only work and [`StageQueue::start_whole_file`](../crates/sync-resources/src/memory/pipeline.rs)
for a pipeline. Both require an explicit choice by the host. Fixed CLI
profiles and strict bounded budgets keep their limits. Retire the separate
v2 compatibility policy that allows growth after allocation with the
[grace period](sync-v3.md#self-hosted-upgrade-grace-period).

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

The queue preserves work ahead of the first exclusive request. Once
queued, that request blocks later admissions even for empty notes. Only
permit requests tied to a live operation can pass to finish it. A producer
waiting outside the bounded lookahead has no reserved position.

For example, the mobile profile protects 8 MiB of its 64 MiB. A 56 MiB
attachment operation waits for ordinary capacity. A 57 MiB operation
runs alone with zero excess. An 81 MiB operation runs alone and records
17 MiB of excess. Each price includes all simultaneous copies.

Exclusive work can delay notes and exhaust real device memory. It never
overrides platform allocation limits, missing keys, authentication, disk
space, quota or conditional write requirements. Keep such failures pending
with a reason and retry when that condition changes.

### Scans and local events

[Local stages](../crates/sync-resources/src/memory/local.rs) share the
session generation and the budget's CPU and disk limits. Directory
listing, file lookup and watcher inspection use a disk permit. Scan
hashes acquire bytes and both permits together. Cap outstanding hashes
per scan at `min(host_workers, min(cpu_jobs, disk_reads) + lookahead)`.

A watcher reserves bytes before taking the path lock, then takes the read
and hash permits. Bind the read, path checks and final metadata work to
that reservation so they can finish while a whole file waits. On fixed
Obsidian profiles a deletion registers its intent immediately so push
can see it, then takes a zero-byte reservation before locking paths.
If a queued file grows, release the lock and reservation before retrying.
Cancellation discards stale results. A running host promise or native
worker keeps its permits until it finishes.

- The [CLI](../crates/sync-native/src/session/local.rs) charges one 16 KiB
  digest window regardless of file length. A file that reappears after
  enumeration invalidates the listing.
- [Wasm](../crates/sync-runtime-wasm/src/local.rs) checks the adapter range
  and upload eligibility using the negotiated protocol or the offline
  build default. A file that needs exclusive admission remains eligible.
  Hashing reserves twice the file size for the snapshot and bridge copy.
  Reprice uploads from the current stat. For v2, charge plaintext and three
  copies of the [encrypted body](../crates/sync-content/src/blob/size.rs).
  For v3, use the upload estimate above.
  Metadata encryption uses a CPU permit. Offline v3 drafts use the
  attached store's remote vault ID without fetching a token.
  If the key is unavailable, leave the previous draft and the current
  file intact. On [restart](../tests/sync-e2e/fixed/offline.test.ts),
  rescan with the key before sending pending changes. For new files,
  [select v3 drafts](../crates/sync-runtime/src/realtime/compatibility.rs)
  on a v3 connection or when the release only supports v3. Keep the
  v2 format when the server may still require it. Preserve existing v2
  requests during offline scans until their outcome can be checked.
- [Reconciliation](../crates/sync-runtime/src/reconcile/service.rs)
  checks page lengths against the completed vault and configuration
  listings before preparing deletions. Hosts must report enumeration
  errors, including [unresolved listed files](../apps/obsidian-plugin/src/adapters/vault-files.ts).
  A page count cannot detect omissions in the original host listing.

### Buffer ownership

[Charged](../crates/sync-resources/src/memory/buffer.rs) keeps storage and
its charge together. Use `allocate` or `allocate_async` before creating a
buffer, and `track` for a result produced inside a reserved window. Charge
the capacity of a native vector or the entire backing ArrayBuffer of a
view. Keep the logical file length for digests and wire sizes. A failed
allocation gives back its temporary charge. Existing consumers keep theirs.

A `Hold` accompanies a transfer of ownership. Clones share a charge.
Reserve a separate charge for a real copy. Explicit release prevents
further use of the grant. The budget only admits a replacement after
the last hold drops. If a consumer disappears, drain the outstanding
[worker or promise](../crates/sync-runtime-wasm/src/platform.rs) and
discard the result. [WebCrypto](../crates/sync-runtime-wasm/src/crypto_host.rs),
[the vault writer](../crates/sync-runtime-wasm/src/vault.rs) and journal
writes can capture the active hold when starting a promise. Restore the previous
hold on each return from polling so overlapping operations do not
inherit each other’s reservations. A [native request](../crates/sync-native/src/access.rs)
signals the local executor when its final body handle drops, including
after an authentication retry.

For [direct block uploads](../crates/sync-runtime/src/application/blocks/upload.rs),
an interrupted PUT can move its original ciphertext into the retry cache.
A matching retry takes ownership without copying. The cache can decline
an insertion under pressure. Confirmation discards the ciphertext. The
durable journal remains authoritative in every case.

The v2 working-set estimates and v3 slot sizes still cover internal
crypto and host scratch space. Retained bytes measure the charges
tracked by the runtime. They cannot measure the host allocator or
predict when JavaScript will collect an unreachable buffer.

## Scheduling and backpressure

Each fixed-profile [session](../crates/sync-runtime/src/application/resources.rs)
owns a [stage queue](../crates/sync-resources/src/memory/stages.rs) generation.
Submit the generation and a payload-free descriptor with purpose, byte cost,
stage and priority. The [shared scheduler](../crates/sync-resources/src/memory/schedule.rs)
checks bytes and permits together before claiming either. It can skip an
unfit descriptor without submitting a second FIFO request or evicting
cached ciphertext. A combined read and hash needs both disk and CPU.

| Order at equal age | Work |
| --- | --- |
| P0 | Active note edit or explicit user action |
| P1 | Other notes and metadata |
| P2 | Ordinary attachments |
| P3 | Multi-block bulk transfers |
| P4 | Background traversal and verification |

The initial weights for P0 through P4 are 5, 4, 3, 2 and 1 admissions.
Prefer the highest eligible class with credit, in arrival order within each
class. Refill credits when no eligible class has any left. After 15 other
admissions a waiting job takes precedence as soon as it fits. Count grants
across sessions, independent of poll order or elapsed wall time.

While an aged bulk job waits for bytes or a permit, hold back new work
using the bulk allowance. Small notes and control traffic can still use
the protected share. A job must fit that share to qualify, including any
growth. Reclassify a larger job before retrying. A user action alone cannot
claim protected bytes. When multiple HTTP slots exist, keep one available
for notes and control traffic under bulk load. With one slot, reconsider
all eligible work at the next completion.

A stage grant has a byte reservation and a separate permit. Move the
reservation with the payload. Request zero additional bytes for a stage
already covered by that reservation. Clone the permit into an outstanding
host call and release it after completion. Stopping a session invalidates
its generation and revokes queued and unclaimed stages. Shutdown closes
that session’s queue. An active host call retains its resources until it
settles. Recheck the generation before using its result.

For example, on mobile one 36 MiB reservation can be active while another waits.
Admit a ready 4 MiB note operation from the protected share even if the
second upload arrived first. Once the first block releases, give the
waiting upload its turn. Exercise this order with a stalled transport.

Use [`StageQueue::start`](../crates/sync-resources/src/memory/pipeline.rs)
inside a generation guard before reading. It retries the same offer after
`wait_for_space`. Callback producers can use `try_start` directly.
Supply the working bytes and the additional host send copy
separately. Their sum determines admission and whether a note fits the
protected share. The first stage acquires its permits, payload slot and
full byte reservation together. The send copy has a dedicated hold so the
body cannot consume that space.

The [push](../crates/sync-runtime/src/application/blocks/queue/push.rs)
and [pull](../crates/sync-runtime/src/application/blocks/queue/pull.rs)
drains consider at most `initial_blocks + lookahead` entries at once,
within one page. Separate overlapping paths, including aliases and
ancestors. Process deletes, moves and conflicts in order. After a quota
or stale-base response, join work already running and stop dispatching
new entries. Pull tracks the lowest deferred sequence even when a later
entry completes first. Push closes only contiguous acknowledgement gaps.

On a v3 pull, continue through later pages of the same snapshot when an
entry needs an unavailable metadata or content key, a newer envelope
format, more staging space or a missing host operation. A path still held
by another entry must wait too. Authenticate legacy metadata even when
the catalog lacks a size, including for a retained merge base. Keep the
local edit in place and wait for the size before fetching the body.

For a [device exclusion](../crates/sync-runtime/src/application/blocks/queue/selection.rs),
authenticate the remote path and check the installed source too. Save
the excluded path, entry ID and revision before advancing the cursor.
Keep the source available for verification and leave local edits queued.
When rules change or the client restarts, check newly included IDs even
if the cursor is current. Pin requests to the incremental snapshot and
apply earlier moves and deletions before new entries reuse those paths.
Process newer revisions in incremental order. Clear a marker only after
successful application or confirmation of the installed revision.
A failed replay keeps its marker for the next pull.

Invalid pages, failed authentication with an available key and session
cancellation stop the pull. A completed listing advances the cursor only
up to the first unresolved sequence, excluding that sequence. On retry,
skip revisions already installed. Targeted reads leave the global cursor
unchanged. See the [pull regression tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/deferred.rs).

Only waiting first stages count toward lookahead. A full queue can still
admit work that can start immediately. On `None`, pause the source at the
current entry, call `wait_for_space` with the same generation and costs,
then retry. A wake reserves nothing. Avoid creating one waiter per file.
An aged first stage can keep one payload slot available while waiting
for its other resources.

Release CPU and disk permits before waiting on the network. Each
`Pipeline::stage` after the first uses the existing payload slot and bytes,
so a ready body can drain even with full lookahead. Use `Pipeline::control`
for lease renewal and release under that payload. Reserve standalone
`StageQueue::request` for work independent of a live reservation.
After waiting for an HTTP permit, check the lease before the GET. If it
needs renewal, return the permit before requesting the control stage.
If the renewed lease is already due again at dispatch, stop this attempt.
On cancellation, attempt to release the exact read ID on the original
session. Preserve an in-flight grant until I/O settles. Recheck the generation
after releasing resources because a woken peer can end the session.

Yield between blocks or bounded scan batches. An in-flight `readBinary()`
can occupy a disk permit and its full byte reservation until the promise
settles. Apply backpressure before starting the next file. Never wait for more byte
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
| Obsidian scan, hash, upload or local verification | [Whole-file snapshot](#obsidian-snapshots) on desktop and mobile | Try exclusive admission when eligible, otherwise preserve the edit and defer |
| CLI scan, hash or upload | Repeatable bounded reads, EOF and identity checks, live verification | Defer if the source cannot be verified |
| CLI selective reread | Exact ranges on the verified source | Repeat the bounded sequential pass |
| Download to a new path | Private staging and creation that cannot overwrite another file | Verified buffered create with normal or exclusive admission, otherwise show pending metadata |
| Replace a file | Verify the installed base and publish conditionally | Supported conditional text update or preserve both versions |
| Rename or delete | Verify ownership and unchanged bytes at the operation boundary | Preserve existing paths and defer |

The [native source](../crates/sync-native/src/vault/source.rs) and
[native staging](../crates/sync-native/src/vault/staging.rs) belong to the CLI.
The [CLI](../crates/sync-native/src/session/blocks.rs) supports exact ranges
on the verified open file. A sequential-only source must repeat its
verified pass to supply missing blocks. A private manifest stage declares
creation and replacement independently. The CLI checks replacement support
for the destination directory. Direct blocks use the buffered writer.

The [Wasm adapter](../packages/sync-runtime/src/host/vault-ports.ts) declares
`blockReader` and `blockWrites`. Both JS reader modes return a complete file.
Only an explicitly selected bounded reader can use `readBlock`. Neither mode
grants range access. The [Obsidian adapter](../apps/obsidian-plugin/src/adapters/vault-adapter.ts)
selects a snapshot on both platforms. The runtime checks the adapter again
before publishing a download or applying a path change.

Buffered creation requires a copy to an absent destination and cleanup of
the private copy. For a Markdown replacement, verify the installed hash
and require a byte-preserving comparison in the conditional text writer.
[Price the incoming file and installed base separately](#download).
A missing size on a legacy base requires a fresh stat before admission.
A verified installation or rename recovered from its journal can
finish without repeating the write. Keep the first unresolved sequence
pending while processing later independent entries.

On v3, [recover pending installations](sync-v3.md#interruption-and-installation)
from the entry index even if the incremental listing is empty. Before
settling a superseded installation, persist the newer revision in the
deferred file store. This protects the interval between two entry commits
when the cursor already covers both. V2 host write recovery remains
separate. The CLI retains completed trash captures until manual cleanup.

The [Obsidian move handler](../apps/obsidian-plugin/src/adapters/verified-move.ts)
captures the source under a fresh name in a revision-specific vault trash
folder. It checks the captured bytes before copying to an absent destination.
A deletion keeps the capture in trash. A rename also keeps it so that edits
through an open handle remain recoverable. If a save races capture, restore
into a vacant source path without overwriting a recreated file. On restart,
check the capture and destination before committing the entry. Adapter
operations are separate calls. After restoring a failed capture or finding
a recreated source, keep the captured bytes under a fresh trash name so
another attempt at the same revision can proceed. Exercise these races
on real devices in V09.

### Saves during publication

Check the tracked identity after writing an install intent and compare
the source inside the conditional writer. If a save races publication,
keep the cursor before that change. For a live source still owned by the
same entry, [retract the attempt](../crates/sync-runtime/src/store/ops.rs)
only if the journal and original base still match. Invalidate the cached
timestamp in that transaction so even a same-size save needs a fresh hash.
An absent source might still be in a private capture. Retain its journal
without queuing a deletion. If the writer reported success and the
live digest then changed, retain the journal for post-install recovery.

Release the first reservation before [rescanning the path](../crates/sync-runtime/src/application/blocks/rescan.rs).
Price the current size and recheck ownership after admission. Scheduled
v3 sync records a changed digest as an upsert against the original base.
Mark the newer remote revision for replay so the following push skips
that edit until pull reconciles it. A follow-up pull in the same sync
can resolve a conflict and upload the saved bytes as a separate copy.
A download-only pull queues no uploads. Legacy rows and edits that
exceed the reader limit remain available to the next full scan.

### Obsidian snapshots

For plugin submission compatibility, use [Vault.readBinary(file)](../apps/obsidian-plugin/src/adapters/vault-adapter.ts)
or [DataAdapter.readBinary(path)](../apps/obsidian-plugin/src/adapters/vault-files.ts)
for local binary content on **both desktop and mobile**. Keep Node
`fs`, `node:fs` and their promise variants out of plugin code and bundled
dependencies, including dynamic imports and desktop-only branches.
Do not use absolute paths, a native bridge or a file picker to bypass the
vault API. The two platforms may differ in budget and concurrency.

1. Stat the file and price the peak live set for the operation. Include
   the entire input, bridge copies, worker buffers, crypto scratch and any
   overlapping HTTP body. Recheck the size and expected identity after
   waiting for admission. Defer unknown sizes and requeue changed files
   before calling `readBinary()`.
2. Read once per snapshot. Follow the [reader checks](../packages/sync-runtime/src/host/files.ts)
   for returned length, size and timestamps. Use views for block processing
   where safe. A small view pins the full backing buffer. Charge copies
   separately and retain the grant until the last consumer releases it.
3. Release the snapshot before a required live check. Budget a fresh
   whole-file read and verify the current file against the expected digest.
   Reconcile any change. A cached view cannot verify a later save.

The ledger limits admitted work. It cannot cap the host allocation if a
file grows between stat and `readBinary()`. Discard an unexpected result
before processing, measure host peaks separately and defer any operation
that requires an enforceable per-read bound. Slicing after the read cannot
reduce its initial allocation.

Defer only the affected operation. Distinguish temporary contention from
unsupported I/O, budget, disk space, server quota, stale edits and missing
keys. Retry when the relevant condition changes. Never treat an unreadable
or uninstalled file as deleted.

For v3 downloads, the [scheduler](../crates/sync-runtime/src/scheduler/status.rs)
distinguishes unsupported writes, unavailable buffers and full staging
storage. Obsidian records `installation_deferred` with the reason and the
CLI reports local disk exhaustion on stderr. Leave the affected change
pending. A server quota rejection and a transient failure have separate
signals, `storage_quota_exceeded` and `retry_scheduled`.

## Data paths

### Upload

**Obsidian v2 and v3.** Start with one [admitted snapshot](#obsidian-snapshots).
For v2, preserve the [single authenticated envelope](../crates/sync-content/src/crypto/blob_v2.rs)
and budget the encrypted body and transport copies. For v3, feed the
partitioner from the snapshot and extract missing blocks from that same
buffer. Block reuse saves network bytes even though the local read is whole.

**CLI v2.** For a fixed budget, verify the admitted size and modification
time on the [opened file](../crates/sync-native/src/vault/source.rs)
before allocating the snapshot. Reserve the exact length and check for
growth with a separate one-byte read. A short read or an extra byte makes
the snapshot stale. Retry verification can stream the digest.

**CLI v3.** Start with a [charged window](../crates/sync-content/src/v3/plan/scan.rs)
of up to 1 MiB plus one EOF probe
byte on [streaming sources](../crates/sync-content/src/stream.rs). Short reads
do not prove EOF. At or below the minimum cut, hash the fragments once.
Emit a direct block only after verified EOF and an identity check,
including authenticated empty input. Otherwise feed every
byte, including the probe, through the [same partitioner](../crates/sync-content/src/v3/partition.rs).
Count any read-ahead and the reusable 8 MiB window. Even a file under
8 MiB can require a manifest.

**Shared v3 planning.** Compute file and block digests during planning.
Allocate the [partition window](../crates/sync-content/src/v3/plan/scan.rs)
once from the admitted length. Keep at most 1,024 descriptors per manifest.
Authenticate previous pages one at a time and check them against the parent
again when indexing their records.

- Obsidian keeps up to four previous pages in memory when their IDs and
  the maximum possible new plan fit the 8,192-object index. A snapshot
  limited to a 32-bit length yields at most 4,096 cuts. For larger bases,
  [Dexie](../apps/obsidian-plugin/src/adapters/dexie-store/plan-index.ts)
  stores page records and block lookups separately under a random scan ID.
  If scratch is unavailable or runs out of space, discard partial decisions
  and plan from the same snapshot without prior reuse. Invalid pages and
  conflicting IDs still fail the plan.
- The CLI uses private SQLite databases for [pages](../crates/sync-native/src/session/manifest.rs)
  and [block lookups](../crates/sync-native/src/store/plan_index.rs) with
  respective cache targets of 1 MiB and 2 MiB. Small files without prior
  pages can use the in-memory index.

Scratch contains no file bodies and cannot authorize a retry. Both hosts
record the [upload attempt](sync-v3.md#client-declaration-journal) before
scanning the source and finish the declaration journal before opening a
manifest transfer. An interrupted scan starts over with a fresh ID. An
interrupted transfer retains its ID while the client checks server progress.
A journal quota failure defers that file. Each transfer sends one object
at a time and yields between blocks.
Verify each missing block against the plan before encryption and revalidate
the live source before commit.
Network speed must never affect cuts, IDs, key scope or [retry rules](sync-v3.md#upload-retry-and-commit).

### Download

On both plugin platforms, assess network streaming and staged writes
independently of local reads. Price creation and verification before GET,
including any existing destination, staging file or backup read in full.
Use [exclusive admission](#exclusive-admission) for required whole-file
reads that exceed the ordinary allowance. Preserve the destination when
verification or conditional publication is unavailable.

The [manifest reader](../crates/sync-runtime/src/application/blocks/manifest/download.rs)
authenticates the revision, checks membership under each parent and verifies
every block occurrence before hashing and appending it in order. It releases
each block before fetching the next. The CLI uses a temporary [SQLite index](../crates/sync-native/src/store/plan_index.rs)
with a 2 MiB cache target to compare repeated IDs across pages. The
[read lease](../crates/sync-runtime/src/application/blocks/manifest/lease.rs)
must remain valid through the final length and digest check. After expiry
or cancellation, drop the private stage and restart at the root with a new
lease. Keep plaintext out of sync databases and retry queues.

The CLI [reserves disk](../crates/sync-native/src/session/blocks/download/space.rs)
before requesting the root. The per-process budget adds up the private file
and installation copies on each volume. A replacement can also need space
on the journal volume before falling back to the destination mount. A rename
preserves the original without allocating another full copy. Each completed
append reduces the outstanding reservation. Recheck mount identities and
free space before installation. External writers can still consume space.
If private staging runs out of space, leave that sequence pending and
continue independent work.

Only a verified file enters [conditional publication](sync-v3.md#interruption-and-installation).
Obsidian keeps the [buffered sink](../crates/sync-runtime/src/application/blocks/manifest/stage.rs)
on both platforms. The 8 MiB limit applies to each v3 block. An assembled
file and a legacy ciphertext must each fit the host's 32-bit buffer length.
Actual allocation and string limits can be lower.

[Reserve](../crates/sync-runtime/src/application/blocks/pricing.rs) the largest
applicable phase below plus 4 MiB minus 128 bytes of scratch, preserving the
36 MiB allowance for a full framed block. All figures are bytes. Let `n` be
the incoming plaintext length, `p` the installed length (zero for creation)
and `c` the stored v2 envelope length.

| Phase | Simultaneous buffers |
| --- | --- |
| Direct block | `4 × (n + 32)` for transport and decryption |
| Manifest | `n + 4 × (min(n, 8 MiB) + 32)` including assembled output |
| Original v2 envelope | `2 × c + n` for the response, crypto input and plaintext |
| Create | `2 × n` for output and the private copy verification read |
| Replace Markdown | `3 × n + 5 × p` for both byte buffers and worst-case UTF-16 replacement, expected and live text |
| Verify or replay | `2 × max(n, p)` for a live read and bridge copy |

Use [exclusive admission](#exclusive-admission) if the peak exceeds the idle
allowance. Stat the destination before fetching and check each live read
against the priced length. Replay may see either version. After writing,
release the output and verify against the incoming length. When the host
cannot allocate the assembled output or decode either Markdown version,
leave that sequence pending. Decode the original once and reuse the exact
text for the conditional write. Record a fresh buffered installation only
after preparing the output, so a failed allocation cannot strand a later
revision.

For [remote moves and deletions](../crates/sync-runtime/src/application/blocks/queue/changes.rs),
charge twice the installed length on Obsidian. Verify each copy in sequence
under that grant, including on restart. A metadata commit or its echo
allows the same fresh verification as an upload receipt.

For [v2 pulls](../crates/sync-runtime/src/pull/preparation.rs), price
dependent path changes as one batch before acquiring locks. Include the
retained downloads, journal ciphertext and any local comparison and
backup. Reserve two copies of the largest live or incoming file for
sequential digest checks. Keep the grant through attachment cleanup after
commit. If the captured file has grown beyond the limit, leave it available
for recovery. A growth race before writing can require a fresh plan.
A fixed profile reserves the ordinary bulk window for unpriced v2
downloads, pending conflicts and journal replay. A cached base and any
conflict copies must fit alongside the incoming file. Recheck the digest
of the decrypted base before merging. Keep a failed journal for retry.

Before replaying an interrupted Obsidian attachment write, stat the live
path and private files. Reserve four times the largest length for a prefix
comparison and bridge copies. Check sizes again before reading. This
priced recovery can run alone above the ordinary budget. Offline startup
precedes the runtime and serializes the same stat-bounded reads. A v2 settings
restore without size information uses the ordinary bulk window, checks
the buffered response before decryption and rechecks ownership, rules and
the original entry under the path lock before writing.

A short [private write](../apps/obsidian-plugin/src/adapters/vault-adapter.test.ts)
never starts a destination copy. Before advancing the base, hash the live
result. A retry can accept an exact match without another GET. Preserve a
partial destination or an external save and leave its sequence pending.

### Managed Obsidian settings

Use the active configuration directory and [category rules](../crates/sync-runtime/src/rules/config.rs)
on both Obsidian profiles. Disabled categories retain replay markers.
Workspace state, Synch’s own files and reserved paths stay private,
including case aliases. A rule change invalidates work admitted under
the previous selection.

[Settings restore](../crates/sync-runtime/src/application/blocks/queue/config.rs)
uses an authenticated v3 snapshot of selected IDs without advancing the
incremental cursor. Explicit restore runs before the new scan. Scheduled
pull can recover a missing setting after its unsent deletion was canceled
while sync was disabled. Rebuild these candidates from local tombstones
on restart. Leave dispatched mutations for acknowledgement.

Use the normal download budget for direct blocks, manifests and legacy
v2 files. An enabled setting prefers the remote revision over a recorded
local edit. Check the live file against the observed edit before applying
it. A newly saved file or a change in ownership stops publication. Use
conditional text replacement when possible and the [recoverable capture](../apps/obsidian-plugin/src/adapters/replacements/index.ts)
for binary assets. If the vault configuration directory changes, keep
its recovery records dormant until the original directory is active again.
Recheck selection before writing. Verify the result
before committing the new base and retiring any first-scan draft in the
same transaction. After an interrupted commit, accept a local file only
when its digest matches the authenticated download, even if v2 metadata
omitted the digest. A remote deletion moves the verified file to trash.

### History and merges

Authenticate the retained source revision and its root before reading
[preview bytes](../crates/sync-runtime/src/application/blocks/retained.rs).
Use the same verifier as installation for whole files, direct blocks and
manifests. The optional preview must fit the ordinary bulk allowance.
Price the larger of transfer with the retained copy and rendering with
the bridge copy and decoded text. An unsuccessful preview leaves the
vault, edit base and cursor untouched.

For a pending Markdown edit, [find the exact base](../crates/sync-runtime/src/application/blocks/queue/merge.rs)
in retained history. Check the revision, path, reference and verified digest
against the saved base. Price both downloads, all three inputs, the line vectors,
diff table and conditional replacement before fetching content. A capacity
shortfall leaves the local edit on disk, its base in the store and the
incoming revision on the server. Retry at the same cursor gap. Publish
a clean merge only if the original bytes still match, then verify the
result before rebasing any remaining edit.

If the merge exceeds the comparison table limit or a clean merge cannot
be written conditionally, leave the edit pending. The table limit is
fixed, so retrying unchanged inputs alone cannot clear that limit.
A [replay marker](../crates/sync-runtime/src/application/blocks/queue/changes.rs)
keeps an edit with a known newer remote revision out of the following
push until pull resolves it. Other files can continue.

For overlapping edits, a missing historical base, binary changes or a
remote deletion of an edited file, consult the current device policy.
[Stage and verify the incoming content](../crates/sync-runtime/src/application/blocks/queue/replacement.rs)
before moving the local file or clearing a pending deletion. Keep that
stage charged while checking the live source and verifying the move.

- With `conflict-copy` (the default, including the CLI), derive the copy
  name from the local mutation ID. A retry rechecks an already published
  copy even if the setting changed. Register it under a fresh entry ID.
  The [conflict pane](../apps/obsidian-plugin/src/ui/conflicts/conflict-files.ts)
  pairs it with the original. V3 copies sync as ordinary files. Timestamped
  v2 copies remain local.
- With `prefer-remote`, Obsidian keeps the verified local bytes in vault
  trash and publishes no conflict copy. Managed settings retain their
  separate remote-first rules.

For either policy, create the verified remote file only in a vacancy.
A failed read never authorizes moving the local edit.

### Restoring one version

For a [v3 restore](../crates/sync-runtime/src/application/blocks/restore.rs),
match the selection against the entry’s retained history and authenticate
the original metadata. Seal new metadata for the next revision, preserving
the original content reference and any unknown v2 length or digest. A
deletion uses the current path and no content reference. Check both paths
and hash the live file under a reservation before dispatch. Leave an
occupied destination or a local edit untouched.

Persist the request with the entry, outside the upload queue. An explicit
retry within 24 hours reuses the same mutation ID, version ID, base, operation,
reference and sealed metadata even if the history listing has expired.
After expiry or a different selection, authenticate the current server
revision and require the original base before replacing the request. Never
rebase it automatically. A confirmed rejection clears the matching request.
On acceptance, check the source version and revision in the reply and
[pull the result](../crates/sync-runtime/src/application/blocks/session.rs).
Advancing the local base clears the request in the same transaction.

### Restoring deleted files

On v3, [list only deletions](../crates/sync-runtime/src/history.rs) whose
names can be authenticated. Skip a well-formed envelope that selects an
unsupported key. Keep the server's pagination cursor even if no names
remain on that page. Malformed metadata and failed authentication with
the available key still stop the listing. Before replaying a saved
restore, verify both the metadata key and the original content key.

[Batch restore](../crates/sync-runtime/src/application/blocks/restore/deleted.rs)
checks current revisions by entry ID. Authenticate the selected deletion
and the most recent retained file version. A v2 deletion can include a
rename, so use the authenticated name at deletion. Check local ownership,
storage and competing selections. When the device is behind, check live
paths in pages of metadata from its cursor through the same server snapshot.
This check neither downloads bodies nor advances the cursor. Another
device can still claim a path after that snapshot, so installation must
also check the destination.

Journal each eligible request before sending up to 100 mutations together.
A device that never installed the file can keep the request without
claiming the path. An ordinary pull can pass the original deletion
without submitting the request or forgetting its ID. A missing response
triggers a read of the current revision. Match the exact encrypted metadata,
reference and revision before treating it as accepted. An explicit retry
can reuse an unresolved request against the same deletion. After expiry,
require the same retained version before issuing a new request.

Use ordinary pull and its memory reservations for all confirmed restores.
Check each installed base before counting it as restored. Report failures
by entry ID, including accepted files still waiting for local installation.

### Competing moves

[Compare each name and content change](../crates/sync-runtime/src/application/blocks/queue/changes/plan.rs)
against the same entry ID and authenticated edit base. For ordinary files,
apply these rules when a newer revision arrives during a local change.

- If both replicas rename the file, use the first name committed to the
  server. If only one replica renames it and the other edits it, keep
  the edit under the new name. [Queue a metadata-only rename](../crates/sync-runtime/src/application/blocks/queue/moves.rs)
  when the verified bytes already match the current remote revision.
- If both edit the file, identical edits need no merge. For different
  edits, try a [three-way merge](#history-and-merges) at the selected
  name. Verify the original revision at its original path. If the base
  is missing or the edits overlap, apply the device conflict policy
  and keep the remote version at its committed name.
- If the rename commits first, a deletion based on the old name leaves
  the renamed file intact. If the deletion commits first, keep the
  original ID deleted. Preserve the local rename as a new conflict copy
  by default or in vault trash with `prefer-remote`.

Recheck ownership of the original, local and incoming paths under lock.
An unrelated occupant blocks the move. [Hold the competing upload](../crates/sync-runtime/src/application/blocks/queue/push.rs)
until the path is free and allow unrelated uploads to continue.
Record the incoming revision before moving the source. If the app stops
between moving and merging, verify the bytes at the new path before
resuming the same revision.

### Stale uploads and lost acknowledgements

When the server rejects a v3 commit with `stale_revision`, verify the
entry ID, mutation ID and submitted revision. [Record a hold](../crates/sync-runtime/src/application/blocks/receipt.rs)
for that entry before allowing its draft to change. The marker records
the minimum revision to fetch. The edit still uses the original base.
Stop starting uploads, finish admitted transfers and pull the latest
changes. If the incremental listing misses the entry, [look it up by ID](../crates/sync-runtime/src/application/blocks/queue/pull.rs)
without advancing the global cursor for that lookup.

[Recheck the pending edit](../crates/sync-runtime/src/application/blocks/queue/stale.rs)
after authenticating the incoming revision. Price a fresh read at the
current file size, recheck path ownership and hash the live bytes even
if the timestamp is unchanged. Include a file recreated while a deletion
was in flight. Resolve edits and moves against the original base. Resume
the queue after pull, skipping any entry that still has a marker.

When a reply is lost, preserve the exact dispatched request. An authenticated
echo of the submitted revision confirms success. A different immediate
successor rules it out. If a later revision hides the outcome, replay the
original mutation ID, encrypted metadata and proof within the 24-hour
[receipt window](sync-v3.md#upload-retry-and-commit). The server checks
receipts before the edit base. An accepted receipt establishes the base
for any later local save. A stale reply allows reconciliation against the
original base only while the receipt is still valid. If the window closes
and the outcome remains unknown, keep the journal and hold the upload.

### Upgrading pending v2 changes

[Check v2 requests](../crates/sync-runtime/src/application/blocks/queue/upgrade.rs)
against the authenticated listing on pull or a batched lookup by entry ID
on push. An exact echo must match the next revision, operation, encrypted
metadata and content identity. Check both names under lock and hash the
current file within its own reservation. Record the confirmed base and
any newer save together. A recovered reply does not count as a new upload
or advance the push cursor.

When the base matches, [replace the v2 intent](../crates/sync-runtime/src/application/blocks/queue/upgrade/convert.rs)
and its base representation in one conditional write. Preserve the entry
ID, base revision, original path, digest and whole root. A create requires
an empty server lookup by ID. A previous local blob saved by v2 during
restaging cannot become a server base. Use the verified live length and
digest even when the original size is missing. An unchanged rename keeps
the root. A deletion targets the server name even after an unsent rename.

A restart sees either the original v2 request or one editable v3 draft.
[Size warnings](sync-v3.md#7-quota-and-accounting) trigger a recheck on
connection. Leave a missing source, ambiguous outcome or unresolved local
journal pending and continue independent work. A [restore selection](sync-v3.md#upgrading-a-device-with-pending-work)
from v2 history requires the same retained version and its own v3 journal.

### Legacy reads

A v3 listing can include [v2 deletions](../crates/sync-runtime/src/application/blocks/legacy.rs).
Authenticate the entry ID, revision, delete operation and optional historical
blob ID without fetching content. An unknown ID cannot authorize a local
move. A v2 client may have renamed the file before sending the deletion.
Verify ownership and the digest at the installed path, leaving any other
owner of the final name alone. If the v2 record lacks a size, stat the
source before reserving the verification buffers. Save the verified size
with the pending deletion so a restart can recheck the copy in trash.

The [v2 estimates](../crates/sync-content/src/blob/size.rs) reserve plaintext
plus three encrypted lengths for upload and three envelope lengths for
download. A v3 revision can still reference one original v2 envelope.
Authenticate the revision and bind the [direct GET](sync-v3.md#legacy-reads)
to its entry, revision and root. Obtain the stored ciphertext length before
admission. Refresh missing size information before retrying. Never infer
a zero length from missing metadata.

- **CLI.** Stream the envelope through incremental GCM verification into
  private staging with bounded buffers and reserved disk space.
- **Obsidian desktop and mobile.** Reserve memory from `rootCipherBytes`
  before the GET. The server [checks the stream](../apps/api/src/server/engine/application/downloads/response.ts)
  against its stored ciphertext length. `requestUrl()` buffers the full
  response before the plugin can check its exact length and decrypt it.
  A noncompliant server can still cause an initial host allocation. Charge
  the full response, bridge copies, plaintext and verification peak. Use
  [snapshot rules](#obsidian-snapshots) for local reads on both platforms.

Verify the final tag, length and any authenticated digest before publishing
or exposing bytes to preview, history or merge. On failure or interruption,
discard unverified output and retry from byte zero with fresh authorization.
Preserve the installed file and edit base. Continue other eligible work.

## Measurements

Keep diagnostics local and opt-in. Use bounded aggregates by stage, operation
class and host capability. Exclude paths, content, digests, keys, account,
vault and entry identifiers. Missing observations stay unknown.

Fixed-profile v3 transfers add `stageTimings` to the local admission
snapshot once a stage completes. Each of `cpu`, `disk`, `readAndHash`
and `http` reports `calls`, cumulative `waitMs` before admission and
`serviceMs` from admission through callback completion. First-stage
wait includes lookahead and payload contention. Errors count as completed
attempts. Dropping an unfinished callback produces no timing sample.
Concurrent durations can overlap.

Each [native](../benchmarks/sync/native-worker.rs) or [Wasm](../benchmarks/sync/src/metrics.ts)
benchmark sample enables measurements on its existing session budget just
before transfer, after setup and scanning. The sample JSON includes
`peakChargedBytes`, `peakRetainedBytes`, `peakPendingAdmissions`,
`peakLegacyOverageBytes`, `peakExclusiveOverageBytes`, `admissionGrants`,
`admissionWaits`, `admissionCancellations` and `cacheEvictions`. The legacy
peak records the largest excess above the ceiling during v2 compatibility
work. The exclusive peak records the largest planned whole-file excess
above the same ceiling. Both are included in `peakChargedBytes`. Comparing
revisions requires the admission metrics API on each revision. A missing transfer
snapshot fails the sample. The peaks describe budget accounting and can
differ from sampled process memory.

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
In Obsidian, tune the number of simultaneous whole-file reads while
keeping each snapshot fully charged. Never count a smaller processing
window as a smaller disk read.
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
| Empty, 4 KiB, 1 MiB ± 1 byte, 8 MiB ± 1 byte and repeated inputs | Native and Wasm agree on [encoding vectors](sync-v3.md#encoding-vectors), cuts, digests, root kinds and reuse decisions. Use generated page records for multi-page cases beyond the snapshot limit. |
| 100,000 generated notes and a live edit during a slow transfer | Use a 10 GiB CLI transfer and a fitting Obsidian attachment. The note completes before the bulk transfer ends. Report p95 from individual edit timestamps. |
| Increasing generated CLI inputs at fixed concurrency | Charged buffers stay under the same ceiling. Generate large inputs incrementally. |
| Obsidian snapshots at the admission boundary | Run the [plugin checks](sync-mobile.md#validation) on desktop and mobile under both protocols. Separate normal and exclusive cases. Measure host copies, RSS and the largest admitted input separately. |
| Disk full, corrupt final tag, missing key, interrupted install and lost reply | No unauthenticated output, lost edit, duplicate commit or cursor gap. |
| Real desktop and mobile devices | Compare peaks, UI delay and energy where observable. Test background termination, fresh and occupied paths, and downloads above the local upload limit. |

### Phase 1 exit check

Run `pnpm -C tests/sync-e2e test:fixed` after installing the
[build tools](../CONTRIBUTING.md#build-the-sync-runtime). The
[tests](../tests/sync-e2e/fixed/transfers.test.ts) use a temporary Node
server, real HTTP and WebSocket traffic and isolated release builds in
`target/fixed-e2e`. Only those builds set `synch_fixed_e2e` to negotiate
v3. The regular CLI and plugin keep their release policy.

- The [upgrade fixture](../tests/sync-e2e/fixed/upgrade.test.ts) alone
  enables the self-hosted grace period in both clients. It keeps the CLI
  SQLite store and reopens the Obsidian Dexie store on simulated IndexedDB
  across cancellation. Check the mutation ID, declaration and cursor before
  resuming, then verify journal cleanup on both clients. See the
  [engine results](sync-v3.md#engine-integration-todo) for the scope of the run.
- The [CLI](../tests/sync-e2e/fixed/cli.ts) generates a 48 MiB attachment
  incrementally under a 44 MiB budget with 8 MiB protected. In each
  direction the [probe](../crates/sync-native/src/session/fixed_e2e.rs)
  requires simultaneous note and bulk grants. It cancels on a successful
  block response after SQLite records the note. The next process opens
  the same vault, completes the transfer and reaches cursor 2. No partial
  attachment is visible after cancellation.
- The [Wasm host](../tests/sync-e2e/fixed/wasm.ts) uses the 64 MiB mobile
  profile and a whole-file snapshot adapter. During an online scan it
  commits a note, a 4,764,300-byte two-block file and an 11 MiB input
  whose upload runs alone. The receiver verifies all three at cursor 3.
  A separate test cancels during a block
  PUT or GET and reopens the same in-memory store. A mobile peer receiving
  the CLI data installs the note and the 48 MiB attachment. The attachment
  runs alone, with a charged peak of 100 MiB minus 128 bytes and an excess
  of 36 MiB minus 128 bytes. The cursor reaches sequence 2.
- Check SHA-256 after transfer, cursor gaps, peak charged bytes, zero
  legacy and exclusive overage for ordinary work, and release of
  reservations, queued admissions, payloads and stage permits. These are admission measurements. Process RSS,
  native Obsidian behavior and device safety require separate checks.

The [isolated replica tests](../tests/sync-e2e/fixed/replica.test.ts)
also exercise CLI `pull` and Wasm `pullOnlyOnce`. Both reject pending local
changes before opening a socket. On v2 they use the existing read-only
decoder. On v3 they share the download queue and its resource limits,
catch up on newly included remote files and skip local scans and local
mutation replay. They never upload files or commit changes.
Manifest downloads can acquire and release a read lease. Stopping auto-sync
leaves the isolated pull running. Disposing the runtime cancels it.
If a file cannot be installed, the one-shot v3 pull reports an incomplete
replica and keeps the cursor before the earliest unresolved incremental
revision. An older replay can remain pending at the current cursor.

### Further validation

Use [repository build instructions](../CONTRIBUTING.md#build-the-sync-runtime)
and relevant Rust and pnpm tests for each change. Extend the existing
[scenarios](../benchmarks/sync/src/profiles.ts) where coverage is missing.
The [runner](../benchmarks/sync/src/cli.ts) currently supports native smoke
scenarios only. Node/Wasm samples do not establish mobile safety.
Follow [AGENTS.md](../AGENTS.md) for when to run a sync benchmark. Compare
the same workload, client, protocol and environment, and report incomplete
runs separately. Record the fixed baseline before enabling adaptive tuning.
