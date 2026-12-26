# Sync benchmarks

Run from the repository root with `pnpm`. Follow [AGENTS.md](../../AGENTS.md) for when to run a benchmark. Pick one command that exercises the change.

| Question | Command |
| --- | --- |
| Did a common workload regress? | `pnpm bench:sync -- --backend simulation --suite smoke` |
| Does a single edit also converge through the API engine? | `pnpm bench:sync -- --backend simulation --remote api --workload single-push --dataset notes-1k` |
| Does saving one note touch unrelated files? | `pnpm bench:sync -- --workload single-push --dataset notes-10k` |
| How do two sessions and single-file pipelines compete with interactive saves? | `pnpm bench:sync -- --suite pipeline` |
| How does the HTTP limit affect mobile downloads? | `pnpm bench:sync -- --workload initial-pull --dataset notes-10k --network mobile --sweep concurrency=2,4,8,16` |
| How do the six main workloads behave at 10k files? | `pnpm bench:sync -- --suite core` |
| How much does a small edit to a large attachment download? | `pnpm bench:sync -- --backend wasm --workload attachment-pull --dataset blocks-tail --network unstable` |
| Does the result hold on a real filesystem and API? | `pnpm bench:sync -- --backend wasm --workload single-push --dataset notes-10k` |
| How much time does a folder import spend handling create events? | `pnpm bench:sync -- --backend wasm --workload watch-create --dataset notes-1k --network satellite --memory-mib 1024` |
| Do both integration clients still sync? | `pnpm bench:sync` |

**Before running** install workspace dependencies with `pnpm install --frozen-lockfile`. Simulation builds its Rust worker automatically. Integration needs the Wasm bindings. Run `pnpm build:wasm` if they are missing or Rust changed. Native runs also build the release worker automatically.

**After running** check the exit code, failed samples, file counts and work counters before comparing times. The CLI prints Markdown and writes individual samples to `benchmark-results/run.json` or `benchmark-results/comparison.json` at the repository root. Use `--output "$PWD/benchmark-results/name.json"` to keep multiple reports.

## Compare two revisions

Choose the relevant workload. For an optimization study, use A/A to estimate noise and A/B to measure the change under identical conditions.

```sh
pnpm bench:sync:compare -- --workload single-push --base HEAD --candidate HEAD --warmup 1 --iterations 5 --output "$PWD/benchmark-results/aa.json"
pnpm bench:sync:compare -- --workload single-push --base HEAD --candidate working-tree --warmup 1 --iterations 5 --output "$PWD/benchmark-results/ab.json"
```

The driver prepares detached worktrees, pins the benchmark code and alternates base/candidate execution order. Each sample uses a fresh process. `working-tree` includes tracked changes and untracked source files. Simulation comparisons pin the host and worker and use each revision’s own runtime. With `--remote api`, both checkouts also use the same Bun simulation adapter and each revision’s own API engine and dependencies. Both revisions need compatible API test helpers. Both revisions must expose the V3 runtime APIs that the pinned host uses, including the test-support scheduler hooks. Compare only matching fixtures, policies, backends and environments.

- **Paired change** is the median of each pair's `(candidate / base − 1) × 100`. Negative values are faster. Check the faster/tied/slower counts and the A/A median absolute gap. A change inside normal variation is inconclusive.
- **Real time** measures the worker's timed section. **Virtual time** models elapsed disk and network I/O in simulation. Host CPU and real encryption costs appear in real time. Keep the two clocks separate.
- **Loop cost** includes building, setup, measurement, verification and cleanup. Rehearsals count toward loop cost and phase sums. Only passing measured samples enter medians. Incomplete pairs and zero baselines have no speedup percentage.
- **Work** includes file reads and writes, store transactions, body requests, transferred bytes, commits and peak charged memory. `idReadCalls` counts standalone store reads by entry ID, once per call regardless of batch size. It excludes mixed path ownership checks and transactional reads. First note measures local installation or push acknowledgement. Note and foreground-save p95 are calculated within each sample. On mixed datasets also check how many notes finish before the first attachment. Simulation counts HTTP requests at dispatch and bytes for complete ciphertext bodies. A dash means unavailable or inapplicable.

## Inspect a simulation trace

Add `--trace` to a simulation run or comparison. Each measured sample writes Chrome Trace Event JSON under `<output>.traces/` with a `run`, `base` or `candidate` prefix. Warmups skip recording. Large fixtures can generate large files. Open one locally with [Perfetto](https://perfetto.dev/docs/getting-started/other-formats).

```sh
pnpm bench:sync -- --workload resume --dataset mixed --remote api --trace
```

Filter by `measurement` to exclude setup and verification. Each lane shows queued and active slices, including cancelled attempts. IDs are local to a single trace. Dispatch arrows link virtual work to the preceding completion in its ready turn. The `critical` flag marks the longest observed dispatch chain. This is a scheduling view. Simultaneous completions can share a tick and the arrows do not imply content ownership. Engine stage waits and virtual I/O service are overlapping totals. Host poll time includes CPU work and any synchronous API and IPC time. Budget counters sample live peers at operation boundaries. Use the engine's admission metrics for exact peaks.

The trace summary counts time with one or more active disk requests
(`diskBusyMs`), one or more outstanding network requests (`networkBusyMs`)
and both at once (`ioOverlapMs`). Each interval counts once per resource,
including work before cancellation. Disk and network idle times subtract
these spans from the measured virtual duration. Network spans include RTT
and server waits. Host polling uses a separate clock, so these spans cannot
establish CPU utilization or renderer responsiveness.

## Inject a fault and replay it

Select one simulation workload and one `--fault`. The worker arms it after setup, on the measured device only. `--fault-at N` targets the Nth matching operation (1–256, default 1). A batch counts as one operation. An unsupported combination fails before measurement. A missing trigger or an ignored fault fails the sample.

| Fault | Supported workloads | Trigger and recovery |
| --- | --- | --- |
| `disconnect`, `timeout`, `throttle` | `initial-push`, `single-push`, `initial-pull`, `single-pull`, `offline`, `move` | Fail a list, transfer or commit. Timeout waits 30 virtual seconds before failing. Throttling delays new requests by at least 5 virtual seconds. Deliver the runtime's retry timer. |
| `disk-full`, `write-failure` | `initial-pull`, `single-pull` | Fail the local publication before changing the vault. Deliver the scheduled retry. |
| `upload-interrupted` | `initial-push`, `single-push`, `offline` | Stop halfway through a binary PUT. Reopen the saved client and resume the push. |
| `lost-commit-reply` | `initial-push`, `single-push`, `offline`, `move` with `--remote api` | Drop the session after the engine commits, before local acknowledgement. Reopen and resume. |

Each fault sample, including a rehearsal or an observed failure, saves a versioned JSON recording under `<output>.replays/`. The report names it in `sample.replayFile`. It records the catalog dataset, resolved worker settings, seed, fault, actions and observed steps. Replay regenerates synthetic files and fresh encryption keys. It checks the sequence, trigger time and outcome, excluding host timings. A replay of a recorded failure exits with an error identifying the reproduced failure. A divergent replay reports the first mismatched step.

```sh
pnpm bench:sync -- --workload single-push --dataset notes-10 --remote api --fault lost-commit-reply --trace --output "$PWD/benchmark-results/recovery.json"
pnpm bench:sync -- --replay "$PWD/benchmark-results/recovery.json.replays"/run-*.json
```

For a deliberate failure, disconnect before the first download, then fail the first buffer allocation during the retry. The first command below is expected to fail. Reduction verifies the original recording, removes groups of fixture files and keeps the targeted edit, fault, failure stage and error. It writes the retained dataset indices to a new file. It stops on API worker failures and refuses to overwrite an existing recording.

```sh
pnpm bench:sync -- --workload single-pull --dataset notes-10 --fault disconnect --env simulation/environments/allocation-failure.json --output "$PWD/benchmark-results/failure.json"
pnpm bench:sync -- --reduce "$PWD/benchmark-results/failure.json.replays"/run-*.json --output "$PWD/benchmark-results/reduced.json"
pnpm bench:sync -- --replay "$PWD/benchmark-results/reduced.json"
```

- `faultAtMs` is the virtual time of the fault. `firstRecoveredFileMs` measures from that moment to the first new file completion during recovery. It is null if all files already completed. `convergenceMs` ends when recovery drains and is reported only after verification passes.
- `retryCount` counts delivered retry timers and restarts that resume a transfer. `commitAttempts` includes requests that lost their acknowledgement. `acceptedRevisions` is the change in the server cursor during measurement. It must match the expected uploads, or zero for pulls. Verification checks file paths, hashes, edited or moved file IDs, server heads and pending work.
- `wireUploadBytes` and `wireDownloadBytes` include partial encrypted bodies on cancelled transfers. `duplicateBytes` sums positive differences by direction against an independent fault-free run on the same fixture. This estimates extra transfer cost, including changes in batch framing. It excludes control messages. The control runs after verification in a fresh vault. It adds to verification and wall time only.

## Choose a workload

Use `--workload NAME` with optional `--dataset`, `--network`, `--disk` and `--backend`. Defaults are simulation, `notes-10k`, `broadband` and `fast`. Offline scans use `local`. Integration defaults to `local` and the filesystem.

| Workload | Timed operation | Main check |
| --- | --- | --- |
| `reopen` | Reconcile a clean vault with cached size and mtime | No file bodies read, no new edits |
| `initial-scan` | Reconcile into an empty store | Each file queues exactly once |
| `single-push`, `single-pull` | Sync one changed note in an existing vault | One completion and one body transfer |
| `initial-push`, `initial-pull` | Transfer the entire dataset to an empty destination | All files and contents converge |
| `initial-edit` | A second device edits its first installed note while pulling and publishes the change | Both devices have the expected bytes and original IDs. One new revision, no pending edits. |
| `watch-create` | Queue each new note through a create event, then sync (Wasm only) | All events queued, all files received and verified |
| `shared-pull` | Pull into two fresh replicas concurrently with one shared resource budget (simulation) | Verify both replicas and report each completion time |
| `attachment-pull` | Pull a revision that changes the last 4 KiB of a 32 MiB (`blocks`) or 32.25 MiB (`blocks-tail`) attachment on Wasm | Verify the complete file and cursor. Compare downloaded ciphertext bytes. |
| `attachment-save` | Create one note as the first attachment PUT starts (simulation, `blocks-note`) | Both files arrive, the note is acknowledged and the first PUT was in flight at the trigger |
| `priority` | Save 20 notes at fixed points during a background push | All 20 saves acknowledged, save p95 |
| `offline` | Rescan and push after 100 offline edits | 100 completions |
| `move` | Process 1,000 renames from a folder move and sync | No body re-upload |
| `resume` | Interrupt a pull about one third through, reconnect and finish | All installations and final cursor. `resumeToFirstFileMs` measures from the start of the resumed pull to the first new file created, excluding reconnection. |

For `shared-pull`, elapsed time covers both sessions. Admission peaks and
trace spans cover the shared device. Ordinary file, throughput and traffic
counters describe the primary client. `peerFilesApplied` counts the second
client's completions. `primaryPullMs` and `peerPullMs` include any waits for
the other session to release capacity. For `attachment-save`, save p95 is
the latency of one save. When an exclusive snapshot delays watcher
processing until the attachment finishes, measurement includes the next
push turn. Compare it with the attachment completion time
and `notesBeforeFirstAttachment` to detect starvation in either direction.

In simulation, `vaultCopyBytes` counts explicit copies of snapshots and
source buffers into the client and copies into the vault on publication.
It excludes shared references, internal crypto buffers and transport copies.
The simulated host takes whole-file snapshots and publishes buffered
downloads. Use native integration to measure range reads and private staging.

The [shared catalog](../../simulation/scenarios/catalog.json) defines the planned datasets, clients, roles, setup, timed actions and expectations. For `initial-edit`, choose any notes dataset on simulation or Wasm. A live source seeds the vault, so this scenario skips snapshots. `foregroundAt` counts files installed at the edit trigger. The source pulls the published edit once during verification. No further sync runs on the measured client. Native supports planned initial push and pull on the local network.

For initial pushes the initial scan is part of setup. Single pushes include the local event, and offline batches include the rescan. Integration verifies paths and hashes on disk. Push verification uses another client. Resume counts successful filesystem creates because cancellation can interrupt delivery of completion events.

`watch-create` models a folder copy into an open vault while sync is deferred. The files are on disk before timing begins. Events run in order. `watchMs` covers event handling and is included in `totalMs`, which ends after the upload drains. The indexed test store uses the engine's progress deltas and tracks pending deletions and displacements. Both revisions use the same adapter. Older runtimes can read a growing queue on every event, so start at 1k before running larger fixtures.

For Wasm uploads, `firstUploadDispatchMs` and `lastUploadDispatchMs` measure the first and last binary PUT handoffs to the HTTP client from the start of the measured phase, before simulated bandwidth and latency. The p95 and maximum dispatch gaps measure time between consecutive handoffs. Requests can overlap, so a gap can include time spent waiting for a previous response. A single PUT has no gaps. For `initial-push`, the initial scan is timed separately in `scanMs`.

| Planned suite | Coverage |
| --- | --- |
| `--backend simulation --suite smoke` | Reopen, single push and initial pull at 1k |
| `--suite core` | Reopen, both single edits, both initial transfers and priority at 10k |
| `--suite pipeline` | Simulation of a single save, priority under load, two sessions, a multi-block push and pull, and a save during the first PUT |
| `--suite extended` | Offline edits, folder move, mixed mobile push, changing-bandwidth pull, 50k pull and restart |
| `--suite scale` | Single push at 10, 1k, 10k, 50k and 100k files |

The planned suites except `pipeline` also accept `--backend wasm`. Use `--workload` for a single dataset or sweep. `--iterations` accepts 1–100 and defaults to 1 for runs or 3 for comparisons. `--warmup` accepts 0–10 and defaults to 0.

### Environment profiles

These profiles are synthetic. Use `--env` with `desktop` (the default), `local`, `mobile`, `low-end-mobile`, `satellite`, `unstable`, `slow-disk` or a version 1 JSON file. Paths are absolute or relative to the repository root. [mobile.json](../../simulation/environments/mobile.json) is equivalent to `mobile`. Network and disk accept the preset names below or explicit fields. Use milliseconds for delays, MiB/s for bandwidth and MiB for the admission budget. The first link starts at zero. Later links must have strictly increasing integer `afterMs` values.

```sh
pnpm bench:sync -- --workload initial-pull --env desktop,low-end-mobile --sweep concurrency=2,4,8
pnpm explore:sync -- --env simulation/environments/mobile.json --memory-mib 96 -- --record 7 /tmp/synch-7.json
cargo run --locked --profile simulation -p sync-simulation-explorer -- --replay /tmp/synch-7.json
```

Simulation applies explicit `--network`, `--disk`, `--memory-mib` and sweep values after resolving each profile. Choose up to 30 distinct cases. Suites run identical local scans once. Reports retain the resolved settings and SHA-256 fingerprint per group for comparisons. The explorer records the worker settings and keeps choosing ready events from its seed. Its event order is for correctness and does not predict benchmark timings.

### Optional resource models

[handoff.json](../../simulation/environments/handoff.json) switches a fast link to mobile after a 170 ms outage. [constrained.json](../../simulation/environments/constrained.json) combines a slow disk, host memory pressure and a server queue. Omitted options keep the original timings.

| Profile field | Behavior |
| --- | --- |
| `seed`, `network.jitterMs` | Each request adds a deterministic delay in [0, jitterMs). `--seed` overrides the unsigned 32-bit seed, which defaults to 0. Measurement restarts the sequence. Encryption uses fresh keys and nonces independently. |
| `network.links` | An online step may override `rttMs`. An offline step has only `afterMs` and `offline: true`. A later step must reconnect. Existing transfers pause and resume at the new rate. Disk and application timers continue. |
| `disk.readMiBps`, `disk.writeMiBps` | Override the reference `bandwidthMiBps` per direction. Simultaneous reads and writes share one device. |
| `disk.iops`, `disk.queueDepth` | Space dispatches by 1000 / IOPS milliseconds. Stat, read and write requests share a FIFO queue and up to 1024 slots. |
| `memory.capacityMiB`, `memory.pressureMiB`, `memory.failAt` | Model temporary file I/O and ciphertext buffers plus fixed background pressure. Exhaustion or a specified 1-based allocation fails the operation. Only measured buffers are charged. This ledger excludes fixtures and caches and leaves the engine budget `memoryMiB` unchanged. |
| `server.requestLimit`, `server.processingMs`, `server.storageMs` | Limit simultaneous server requests across devices. Charge processing to all requests and storage to object transfers and commits. Release the slot before downloading the response. `apiIpcMs` measures synchronous Bun request/reply time on the host. |

### Inputs and limits

- **Datasets** `notes-10`, `notes-1k`, `notes-10k`, `notes-50k`, `notes-100k` contain 4 KiB Markdown files. `mixed` contains 240 notes and one 8 MiB attachment. `attachments` contains a single 8 MiB file. `blocks` has one 32 MiB binary with a distinct offset marker every 64 KiB so repeated content cannot collapse the transfer. `blocks-tail` extends that file by 256 KiB to exercise a short final block. `blocks-note` adds one 4 KiB note to the 32 MiB dataset. Single note edits, offline batches and moves require notes. Priority, offline, move and resume need more than 10 files.
- **Networks** use MiB/s. `local` adds no latency, with a 1 GiB/s simulated link. `broadband` uses 20 ms RTT and 20 up / 100 down. `satellite` uses 600 ms and 20 up / 100 down. `mobile` uses 120 ms and 2 up / 10 down. `unstable` uses 40 ms and 2 → 0.5 → 4 in each direction at 0, 1 and 2.5 seconds.
- **Simulated disks** use stat/read/write latency in ms and shared bandwidth in MiB/s. `memory` uses 0/0/0 and 4096, `fast` uses 0.05/0.2/0.5 and 500, `slow` uses 0.5/4/8 and 40.
- **Simulation policy** accepts `--concurrency` 1–32, `--batch-size` 1–256, `--memory-mib` 32–1024 and `--readers` 1–8 (up to 64 for scan and offline). Defaults are 32, 32, 512 and 8. These are ceilings. The memory limit applies to runtime admission, while fixtures and the remote consume additional process memory. The adaptive scheduler can use less. `--batch-size 1` disables direct-block batching. Use `--batch-size 256` to model the current server advertisement. The client still caps each batch at 100 items and enforces its frame byte limit. Sweep one option with `--sweep readers=1,2,4,8` on `--workload initial-scan`.

## What each backend measures

### Layer 1 · Simulation

The simulator runs the Rust V3 scheduler, reconcile, local events, admission, crypto and transfer code with indexed in-memory state. A discrete-event clock overlaps timers and fairly shares disk, upload and download bandwidth in separate pools. Keys are fresh per sample. Small-note fixtures on the memory remote use sealed revisions and blocks. API fixtures and multi-block fixtures go through the client upload pipeline. A clean incremental replica starts at the same cursor. Virtual time omits OS caching and CPU execution. Optional server profiles add synthetic processing and storage delays. In JSON, `metrics.virtualMs` is the modeled duration and `metrics.totalMs` is the real time inside the worker. `sample.wallMs` includes setup and cleanup. `timings.wallMs` covers the run and `timings.buildMs` covers its builds. Comparisons also record a top-level `wallMs` across both worktrees.

#### Choose the simulation remote

The [shared host](../../simulation/host/src/simulation.rs) gives each run a fresh key and one timeline for all peers. The correctness explorer controls the order of ready operations. Benchmarks use the bandwidth and latency model with either remote.

| Option | Use | Storage and transport |
| --- | --- | --- |
| `--remote memory` (default) | Fast parameter sweeps and large datasets | Rust remote and client files in memory |
| `--remote api` | Exercise the same workload through the [actual API engine](../../apps/api/test/simulation/vault.ts) | Bun over process pipes, temporary file-backed SQLite, in-memory encrypted objects and simulated sessions |

Both options use virtual client disk and network I/O. The API option opens a local SQLite database for each sample. It requires Bun and API workspace dependencies. The server runs without listening on a network port. A clean incremental fixture is scanned before measurement to populate the stat cache. For `initial-scan` the measured work is local. For `reopen` the API runs during setup and verification.

The report records `environment.remote` and each plan’s `remote`. Older simulation reports used memory. API scenario IDs include `-api` before any fault suffix. Compare only runs on the same remote. Use file counts, transferred bytes and convergence to cross-check the two paths. API processing and IPC affect real duration. Response sizes can also change virtual duration. Neither clock predicts production server latency.

For standalone `--remote api` runs, add `--memory-sqlite` to use a fresh in-memory database
without WAL or file locking. The report records `environment.apiSqlite` as `memory`.
Comparisons and replays use the default file-backed SQLite.

### Layer 2 · Integration

The integration runner uses a real temporary filesystem and local API with `--server self-host` (default) or `--server cloudflare` (local Wrangler). `--backend wasm` runs Node with test Wasm and an in-memory store. Shaping delays apply to list, commit and content operations. `--backend native` uses Rust and SQLite for local-network initial pushes and pulls. Wasm transfer workloads accept `--memory-mib` (32–1024, default 512) as a host cap. Older clients can impose a lower ceiling. The OS page cache is uncontrolled. Neither client measures renderer responsiveness.

Repeated initial pulls and restarts use a private encrypted server snapshot. The driver stops the seed server before copying its database and objects, then restores an isolated copy and opens a new session for **every** sample, including the first. Snapshots are scoped to one command and checkout and removed at exit. Use `--no-snapshot` to measure full seeding each time. Raw reports contain timings and fixture fingerprints, never vault keys.

## Existing integration suites

Run these without `--backend`. Select one preset with `--scenario ID`, or narrow a suite with `--client node-wasm`, `--client rust-native` or `--client all` where supported.

| Suite | Purpose |
| --- | --- |
| `smoke` (default), `quick`, `full` | Cross-client smoke, broader Node/Wasm transfers, or the full set including 1 GiB |
| `reconcile`, `reconcile-tuning` | Offline scans, phase timings, 10k hash and metadata widths |
| `initial-sync`, `initial-latency`, `initial-all` | 10k transfers on both clients, 1k with 40 ms delays and priority edits, or all 18 groups |
| `scheduling`, `bandwidth`, `memory` | Adaptive transfers, rate changes, or large attachments |
| `local` | Node/Wasm CPU, disk and combined scan pressure plus native read-ahead |

```sh
pnpm bench:sync -- --scenario reopen-unchanged-10k
pnpm bench:sync -- --scenario tune-10k-h16-m8
pnpm bench:sync -- --scenario pull-initial-notes-50k --client rust-native
```

The historical `initial-mixed` fixture includes 10k notes and 100 × 10 MiB files. Reconcile phase durations overlap store transaction time. Sums of concurrent hashing operations can exceed elapsed time. RSS is sampled every 20 ms. Loop delay measures excess beyond a 10 ms timer interval.

## Maintain the harness

[Shared simulation](../../simulation/README.md) · [Presets and dimensions](src/planning/plans.ts) · [Integration scenarios](src/planning/profiles.ts) · [Sample lifecycle](src/runners/runner.ts) · [Rust scenarios](simulation/src/workload.rs) · [Report validation](src/reporting/report.ts)

```sh
pnpm -C benchmarks/sync test
pnpm -C benchmarks/sync test:simulation
pnpm -C benchmarks/sync test:lifecycle
pnpm -C benchmarks/sync test:native
```
