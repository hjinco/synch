# Sync benchmarks

Run from the repository root with `pnpm`. Follow [AGENTS.md](../../AGENTS.md) for when to run a benchmark. Pick one command that exercises the change.

| Question | Command |
| --- | --- |
| Did a common workload regress? | `pnpm bench:sync -- --backend simulation --suite smoke` |
| Does saving one note touch unrelated files? | `pnpm bench:sync -- --workload single-push --dataset notes-10k` |
| How does the HTTP limit affect mobile downloads? | `pnpm bench:sync -- --workload initial-pull --dataset notes-10k --network mobile --sweep concurrency=2,4,8,16` |
| How do the six main workloads behave at 10k files? | `pnpm bench:sync -- --suite core` |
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

The driver prepares detached worktrees, pins the benchmark code and alternates base/candidate execution order. Each sample uses a fresh process. `working-tree` includes tracked changes and untracked source files. Simulation comparisons pin the host and worker and use each revision’s own runtime. Both revisions must expose the V3 runtime APIs that the pinned host uses, including the test-support scheduler hooks. Compare only matching fixtures, policies, backends and environments.

- **Paired change** is the median of each pair's `(candidate / base − 1) × 100`. Negative values are faster. Check the faster/tied/slower counts and the A/A median absolute gap. A change inside normal variation is inconclusive.
- **Real time** measures the worker's timed section. **Virtual time** models elapsed disk and network I/O in simulation. Host CPU and real encryption costs appear in real time. Keep the two clocks separate.
- **Loop cost** includes building, setup, measurement, verification and cleanup. Rehearsals count toward loop cost and phase sums. Only passing measured samples enter medians. Incomplete pairs and zero baselines have no speedup percentage.
- **Work** includes file reads and writes, store transactions, body requests, transferred bytes, commits and peak charged memory. `idReadCalls` counts standalone store reads by entry ID, once per call regardless of batch size. It excludes mixed path ownership checks and transactional reads. First note measures local installation or push acknowledgement. Note and foreground-save p95 are calculated within each sample. On mixed datasets also check how many notes finish before the first attachment. Simulation counts HTTP requests at dispatch and bytes for complete ciphertext bodies. A dash means unavailable or inapplicable.

## Choose a workload

Use `--workload NAME` with optional `--dataset`, `--network`, `--disk` and `--backend`. Defaults are simulation, `notes-10k`, `broadband` and `fast`. Offline scans use `local`. Integration defaults to `local` and the filesystem.

| Workload | Timed operation | Main check |
| --- | --- | --- |
| `reopen` | Reconcile a clean vault with cached size and mtime | No file bodies read, no new edits |
| `initial-scan` | Reconcile into an empty store | Each file queues exactly once |
| `single-push`, `single-pull` | Sync one changed note in an existing vault | One completion and one body transfer |
| `initial-push`, `initial-pull` | Transfer the entire dataset to an empty destination | All files and contents converge |
| `watch-create` | Queue each new note through a create event, then sync (Wasm only) | All events queued, all files received and verified |
| `priority` | Save 20 notes at fixed points during a background push | All 20 saves acknowledged, save p95 |
| `offline` | Rescan and push after 100 offline edits | 100 completions |
| `move` | Process 1,000 renames from a folder move and sync | No body re-upload |
| `resume` | Interrupt a pull about one third through, reconnect and finish | All installations and final cursor. `resumeToFirstFileMs` measures from the start of the resumed pull to the first new file created, excluding reconnection. |

For initial pushes the initial scan is part of setup. Single pushes include the local event, and offline batches include the rescan. Integration verifies paths and hashes on disk. Push verification uses another client. Resume counts successful filesystem creates because cancellation can interrupt delivery of completion events.

`watch-create` models a folder copy into an open vault while sync is deferred. The files are on disk before timing begins. Events run in order. `watchMs` covers event handling and is included in `totalMs`, which ends after the upload drains. The indexed test store uses the engine's progress deltas and tracks pending deletions and displacements. Both revisions use the same adapter. Older runtimes can read a growing queue on every event, so start at 1k before running larger fixtures.

For Wasm uploads, `firstUploadDispatchMs` and `lastUploadDispatchMs` measure the first and last binary PUT handoffs to the HTTP client from the start of the measured phase, before simulated bandwidth and latency. The p95 and maximum dispatch gaps measure time between consecutive handoffs. Requests can overlap, so a gap can include time spent waiting for a previous response. A single PUT has no gaps. For `initial-push`, the initial scan is timed separately in `scanMs`.

| Planned suite | Coverage |
| --- | --- |
| `--backend simulation --suite smoke` | Reopen, single push and initial pull at 1k |
| `--suite core` | Reopen, both single edits, both initial transfers and priority at 10k |
| `--suite extended` | Offline edits, folder move, mixed mobile push, changing-bandwidth pull, 50k pull and restart |
| `--suite scale` | Single push at 10, 1k, 10k, 50k and 100k files |

The planned suites also accept `--backend wasm`. Use `--workload` for a single dataset or sweep. `--iterations` accepts 1–100 and defaults to 1 for runs or 3 for comparisons. `--warmup` accepts 0–10 and defaults to 0.

### Inputs and limits

- **Datasets** `notes-10`, `notes-1k`, `notes-10k`, `notes-50k`, `notes-100k` contain 4 KiB Markdown files. `mixed` contains 240 notes and one 8 MiB attachment. `attachments` contains a single 8 MiB file. Single edits, offline batches and moves require notes. Priority, offline, move and resume need more than 10 files.
- **Networks** use MiB/s. `local` adds no latency, with a 1 GiB/s simulated link. `broadband` uses 20 ms RTT and 20 up / 100 down. `satellite` uses 600 ms and 20 up / 100 down. `mobile` uses 120 ms and 2 up / 10 down. `unstable` uses 40 ms and 2 → 0.5 → 4 in each direction at 0, 1 and 2.5 seconds.
- **Simulated disks** use stat/read/write latency in ms and shared bandwidth in MiB/s. `memory` uses 0/0/0 and 4096, `fast` uses 0.05/0.2/0.5 and 500, `slow` uses 0.5/4/8 and 40.
- **Simulation policy** accepts `--concurrency` 1–32, `--batch-size` 1–256, `--memory-mib` 32–1024 and `--readers` 1–8 (up to 64 for scan and offline). Defaults are 32, 32, 512 and 8. These are ceilings. The memory limit applies to runtime admission, while fixtures and the remote consume additional process memory. The adaptive scheduler can use less. `--batch-size 1` disables direct-block batching. Use `--batch-size 256` to model the current server advertisement. The client still caps each batch at 100 items and enforces its frame byte limit. Sweep one option with `--sweep readers=1,2,4,8` on `--workload initial-scan`.

## What each backend measures

### Layer 1 · Simulation

The simulator runs the Rust V3 scheduler, reconcile, local events, admission, crypto and transfer code with indexed in-memory state. A discrete-event clock overlaps timers and fairly shares disk, upload and download bandwidth in separate pools. Keys are fresh per sample. Small-note fixtures use sealed revisions and blocks. Multi-block fixtures go through a real upload. A clean incremental replica starts at the same cursor. The model omits OS caching, server processing and CPU delays from virtual time. In JSON, `metrics.virtualMs` is the modeled duration and `metrics.totalMs` is the real time inside the worker. `sample.wallMs` includes setup and cleanup. `timings.wallMs` covers the run and `timings.buildMs` covers its builds. Comparisons also record a top-level `wallMs` across both worktrees.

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

[Presets and dimensions](src/plans.ts) · [Integration scenarios](src/profiles.ts) · [Sample lifecycle](src/runner.ts) · [Rust scenarios](simulation/src/workload.rs) · [Report validation](src/report.ts)

```sh
pnpm -C benchmarks/sync test
pnpm -C benchmarks/sync test:simulation
pnpm -C benchmarks/sync test:lifecycle
pnpm -C benchmarks/sync test:native
```
