# Sync benchmarks

The default run exercises two client hosts against the local Node API over real
HTTP and WebSocket. `node-wasm` runs the plugin's Wasm transfer engine with a Node
filesystem vault and an in-memory sync store. `rust-native` runs the CLI's native
session with its filesystem adapter and SQLite store in a release-mode worker.
Each client has its own baseline. These measurements exclude Obsidian/Dexie,
mobile devices and deployed network latency.

## Run

Use Node 24, pnpm, the pinned Rust toolchain, and the
[sync runtime build](../../CONTRIBUTING.md#build-the-sync-runtime). The harness
starts temporary servers on loopback. Each sample uses an isolated synthetic
account and real password-wrapped vault keys.

```sh
pnpm bench:sync
pnpm bench:sync -- --client rust-native
pnpm bench:sync:compare -- --base HEAD --candidate HEAD --output /tmp/sync-aa.json
pnpm bench:sync:compare -- --base origin/main --server node --suite smoke
pnpm bench:sync -- --server cloudflare --suite quick
pnpm bench:sync:compare -- --client node-wasm --suite bandwidth
```

`--server node|cloudflare` selects the API (`--runtime` is its legacy alias).
`--client node-wasm|rust-native|all` selects the measured process. The default
`smoke` suite runs the existing 500-note initial pull and the queued mixed push
(240 notes and one 8 MiB attachment), both without artificial delays. Both
clients run sequentially. The other suites currently use Node/Wasm. An explicit
native request for unsupported workloads fails before starting samples.
Node/Wasm seeds pull scenarios and independently receives and verifies pushes
for either measured client.

Local smoke runs once. Revision comparisons use three measured samples per side
and alternate base/candidate order within each client and scenario. Use an A/A
comparison with identical revisions to measure run-to-run variation before
interpreting small changes. Native comparisons require the native worker host
callbacks on both revisions. Use `--client node-wasm` for earlier baselines.

Comparison defaults to a snapshot of the current working tree, including tracked
edits and non-ignored untracked files. To compare committed revisions, specify
`--candidate HEAD` or another git ref. Both revisions run from temporary detached
worktrees. The same frozen benchmark/testkit files and measurement dependencies are
staged into each, while production code and dependencies come from each checkout's
own frozen lockfile. The comparison driver captures source, environment and definition metadata once
per staged checkout. Each sample reads its checkout's metadata and reports its
observed fixture and server policy. Product lockfiles are not rewritten to install the driver.
This also supports baselines predating the new benchmark directory, provided their
public client exports remain compatible. Incompatible drivers fail explicitly.

Default output is `benchmark-results/run.json` or `benchmark-results/comparison.json`.
These paths are ignored by git and survive temporary cleanup. Use a distinct
`--output` for every result you want to retain. Partial results are saved after each
sample. Reports retain source/definition/fixture identities, runtime versions,
configuration fingerprints, raw timings, failed samples and completion metrics.
Run comparisons sequentially on an otherwise idle machine; do not compare timings
from concurrent validation runs or different environments.

## Suites and workload recipes

`quick` runs the six mixed/pagination profiles. `bandwidth` runs four shared-capacity profiles.
`full` includes both suites and three bulk scenarios.
The separate `memory` suite runs `push-large`, `pull-large`, `push-large-batch`
and `pull-large-batch`. The single-file cases use one 100,000,000-byte
attachment. Batch cases use four. Use a local server that permits the
encrypted size and total storage.

To isolate file hashing from HTTP, run the following from the repository root. Each process creates a sparse file, samples allocation growth and
verifies its digest independently. This checks memory scaling only. Sparse
files do not represent physical disk throughput.

```sh
for size in 10000000 100000000 1000000000; do
  pnpm -C benchmarks/sync exec tsx src/scan-memory.ts "$size"
done
```

Runs default to zero warmups. Comparisons default to three measured samples.
Increase `--iterations` when differences are small or sample timings vary widely.
`--iterations` accepts 1–100; `--warmup` accepts 0–10. A single sample is useful for
correctness verification, not evidence of a performance improvement.

| Scenario | Data and operation |
| --- | --- |
| `initial-pull-1GiB` | 2,048 x 128 KiB Markdown notes, 128 x 4 MiB attachments, 32 x 8 MiB exports |
| `incremental-pull-64MiB` | Same synchronized vault; update 128 notes, 8 attachments, 2 exports |
| `queued-push-1GiB` | Same bulk dataset, with local reconciliation completed before timing |
| `pull-notes-no-delay` | Pull 500 distinct 4 KiB Markdown notes |
| `pull-notes-page-40ms` | Same notes; 40 ms before each metadata request, 5 ms before each blob GET |
| `pull-notes-page-120ms` | Same notes; 120 ms before each metadata request, 5 ms before each blob GET |
| `push-mixed-no-delay` | 240 distinct 4 KiB notes and one 8 MiB attachment, attachment queued first |
| `push-mixed-latency` | Same mixed data; 40 ms before every upload and commit request |
| `push-mixed-slow-attachment` | Same delays plus 800 ms before the attachment upload |

Bandwidth profiles use the mixed fixture (240 x 4 KiB notes and one 8 MiB
attachment) for both push and pull, with a 40 ms pre-request delay per blob:

| Scenario | Aggregate encrypted body capacity |
| --- | --- |
| `pull-mixed-bandwidth-2MiB`, `push-mixed-bandwidth-2MiB` | 2 MiB/s throughout |
| `pull-mixed-bandwidth-drop`, `push-mixed-bandwidth-drop` | 2 MiB/s for the first second, then 512 KiB/s |

One shared budget per measured device covers all concurrent blob bodies. Pending
bodies share capacity equally, with unused shares redistributed when a body
finishes. Idle time earns no credit. The model charges upload bytes before issuing
the real PUT and download bytes after receiving the real response, before returning
it to the client. It ticks every 10 ms and accounts for capacity transitions using
elapsed measurement time. Seeding and verification remain unshaped.

This models bandwidth contention as observed by transfer admission, not packet
loss, TCP congestion windows, socket backpressure, or streaming memory usage.
Headers, metadata and WebSocket traffic are excluded from the byte budget. Real
server work does not overlap the simulated body transmission for a given request.
Use these profiles to compare admission policies under a reproducible capacity
constraint, alongside the unchanged quick suite for short-sync regressions.

Delays are independent asynchronous waits before actual requests. They model
scheduling conditions, not actual RTT or shared bandwidth. Responses, validation,
conflict policy, storage, and acknowledgements always come from the real server.
The old fake-server throughput results are not comparable baselines for this suite.

Fixtures are deterministic plaintext recipes generated outside timing, with sizes
and hashes recorded in a manifest. Every sample creates a fresh server and client
process with fresh storage. Seeding uses a separate real client; incremental local
state comes from a preceding real sync. Seed clients close before measurement.
Fixtures are generated directly in the temporary seed or push-client vault.
For repeated Cloudflare samples, the first sample prepares a template with the
empty migrated D1 state and the assets built by the standard `build:public` hook.
Each later sample copies the empty state to its own storage and serves the prepared
assets. Other custom build hooks still run for each sample. A comparison keeps
separate temporary templates for base and candidate. The first sample's
`preparationMs` includes template creation.
Allow several GiB of free disk space for `full`, plus workspace dependency installs
when comparing revisions. Server quotas are checked rather than bypassed.

## Timing and correctness

Authentication, connection setup, fixture generation, and push reconciliation are
outside timing. Automatic sync is deferred until the measured operation starts.
Timing includes `syncNow()`, draining pending/in-flight work, and checking completion
and cursor convergence. Preparation and verification durations are separate. In raw samples,
`preparationPhasesMs` records elapsed milliseconds for each completed preparation
stage: server startup, account and vault creation, fixture generation, seed device
setup and upload, measured client connection, push queue setup, and incremental
baseline sync and changes. Stages that do not run or finish are omitted.
`preparationMs` includes time spent in a failed stage.
A false sync result, error, unexpected conflict, incomplete queue, or timeout fails
the sample. Each worker command has a five-minute deadline; disposal has a shorter
bounded deadline. Server readiness and migrations are separately bounded.

After timing, files are verified by path, count, size and SHA-256 hash, together with
cursor/pending state. Push verification uses an independent receiving client that
fetches and unwraps the key envelope. Verification never constructs an entire vault
snapshot in memory. Failure invalidates the sample even if the duration was fast.

The isolation policy is `fresh-process/prepared-session`: an optional rehearsal exercises the
path but does not imply warm JIT state in each fresh measured process. OS disk caches
are uncontrolled. This suite does not claim cold-disk or steady-state process timing.

## Metrics

Each client reports total duration, unique file completions, first note applied,
first commit acknowledgement and first note acknowledgement when observed.
Explicit push scans have a separate duration. Node/Wasm also instruments its
transport and samples RSS and JavaScript allocations. Uninstrumented native
metrics are omitted. Event offsets are milliseconds since measurement started:

- `totalMs`: measured sync through drain/completion, including small RSS sampler overhead.
- `firstNoteCommitAckMs`: first accepted push reply for a queued Markdown entry.
  This measures the acknowledgement before local completion bookkeeping.
- `firstCommitAckMs`: first successful commit acknowledgement seen by the client.
  This differs from the old fake server's pre-ack `firstCommitMs`.
- `firstNoteAppliedMs`, `fileAppliedP95Ms`, `noteAppliedP95Ms`: unique local completion
  offsets from real client diagnostics. p95 is nearest-rank within a single run.
- `uploadCompletedMs`, `notesAppliedBeforeAttachmentUploadCompleted`: attachment HTTP
  completion and how many notes were applied before it, for mixed scenarios.
- `uploadRequests`, `uploadedBytes`, `downloadRequests`, `downloadedBytes`,
  `commitRequests`, `pageRequests`: attempted requests and encrypted body bytes,
  including retries, excluding headers. Response bytes include failed blob responses.
- `effectiveMiBPerSec`: logical changed MiB divided by measured duration, not network bandwidth.
- `initialRssBytes`, `peakSampledRssBytes`, `sampledRssIncreaseBytes`: whole-client
  process RSS sampled every 20 ms and at the end. Excludes separate server and seed
  processes; misses brief peaks and includes retained client runtime allocations.
- `peakArrayBuffersBytes` and `peakHeapUsedBytes` track the largest sampled
  buffer and JS heap allocations during sync. They can peak at different times.
- `scanMs`, `scanPeakRssBytes`, `scanRssIncreaseBytes` and
  `scanPeakArrayBuffersBytes` cover explicit push reconciliation before
  transfer timing. Pull has no local queue scan and reports zero for these
  fields. Compare absolute RSS peaks too, since retained scan memory affects
  the starting RSS for push.

The memory suite also prints median sampled peaks in MiB.
The console/PR table reports run medians, candidate min/max and successful sample counts. Raw samples
allow inspecting spread; three runs do not justify a run-level p95. Per-file p95 is
not a run-level percentile. Missing events are null, not zero. Incomplete results
never get a percentage speedup. Negative duration change means faster.

## CI and maintenance

Use `@synch bench` on a PR for both smoke clients on Node, or `@synch bench full`
for the existing Node/Wasm full suite. Manual dispatch selects the suite and
API server. When introducing the native worker to a branch, the first smoke
comparison uses the candidate on both sides and labels the result A/A.
Subsequent runs compare the selected commit with its first parent. PR comparisons use the merge commit and its first
parent, fixing the exact base included in that merge. Each client compares both
revisions within one runner; base/candidate sample order alternates.

CI fails on execution, correctness, or invalid-report failures. Performance changes
are initially informational. Reports identify the server and measured client, with
raw artifacts retained for 30 days. Publishing uses trusted default-branch code
with bounded artifact validation and a separate permission scope.

```sh
pnpm -C benchmarks/sync test
pnpm -C benchmarks/sync typecheck
pnpm -C benchmarks/sync test:lifecycle
pnpm -C packages/sync-testkit test
pnpm -C packages/sync-testkit typecheck
pnpm -C tests/sync-e2e test:e2e
```

Ordinary unit tests do not start benchmark servers. Keep E2E scenario assertions
under `tests/sync-e2e`; testkit owns only provisioning and real transport. Keep
workload recipes and measurements here. Two-device propagation, browser/Dexie,
deployed service measurements and distributed load testing are future tracks.
