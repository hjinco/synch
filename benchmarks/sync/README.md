# Offline reconcile benchmark

Build both Wasm modules after changing Rust. Run from the repository root.

```sh
pnpm build:wasm
pnpm bench:sync -- --suite reconcile --output "$PWD/benchmark-results/reconcile.json"
```

For optimization work, start with the 10k scenario. Estimate run-to-run variation
with two copies of the same commit, then compare a change against that commit.

```sh
pnpm bench:sync:compare -- --scenario initial-notes-10k --base HEAD --candidate HEAD --warmup 1 --iterations 11 --output "$PWD/benchmark-results/reconcile-aa.json"
pnpm bench:sync:compare -- --scenario initial-notes-10k --base HEAD --candidate working-tree --warmup 1 --iterations 11 --output "$PWD/benchmark-results/reconcile-ab.json"
```

The comparison runner alternates the order of the two revisions. Each sample
uses a fresh Node/Wasm process, filesystem vault and in-memory store. Rehearsals
are excluded from medians. The OS page cache is uncontrolled and fixture writes
may warm it. A fresh store models first use, without simulating a cold disk.

| Scenario | Local files | Initial state |
| --- | --- | --- |
| `initial-notes-1k`, `initial-notes-10k`, `initial-notes-50k` | 1k, 10k or 50k Markdown files of 4 KiB | Empty |
| `initial-attachments` | 100 binary files of 10 MiB | Empty |
| `initial-mixed` | 10k notes and 100 attachments | Empty |
| `reopen-unchanged-10k` | 10k notes | Clean entries seeded with matching hashes, sizes and modification times |

Only the local `reconcileOnce()` call is timed. The worker has no server.
Fixture creation, store preparation, attachment and verification are outside
the timer. Verification checks paths, contents, local hashes, counts and
pending mutations. Compare only complete, passing runs.

- List includes directory traversal and file stats. Hashing includes file reads
  and uses elapsed time across concurrent tasks. Prepare changes includes
  mutation creation. Store transaction time overlaps commit. Other includes
  host metadata conversion and work outside the timed phases.
- Rust phase markers are compiled into the test Wasm module only. Older
  revisions without markers show dashes. Rebuild if unexpected dashes appear.
- Files/s and read MiB/s use the full reconcile duration. The latter can be
  zero for an unchanged vault. RSS and JavaScript memory are sampled every
  20 ms. The event loop measurement reports the largest delay beyond a 10 ms
  timer interval. Short spikes may be missed.
- Node filesystem traversal and an in-memory store differ from Obsidian's
  indexed file listing and Dexie. Event loop delays here describe the Node
  worker and cannot predict renderer frame times.

## Profiling initial scans

```sh
pnpm bench:sync -- --suite reconcile-tuning --warmup 1 --iterations 3 --output "$PWD/benchmark-results/reconcile-tuning.json"
```

Each scenario uses the 10k notes fixture. In `tune-10k-h16-m8`, the scan can
submit 16 read-and-hash jobs and prepare metadata in groups of eight.
The desktop scheduler starts with eight active readers and can reduce that
number under load. The sweep changes one limit at a time. Overrides require a test Wasm build with both
hooks. Use the regular reconcile suite for comparisons with older builds.

The hash breakdown records the elapsed time of each pre-read stat, file
read, digest and post-read stat. The report takes the median of each sum
across runs. The sums include scheduling and queue delays. Several files
can be in progress together, so use the **Hashing** wall time when comparing
throughput across concurrency levels.

## Local scheduling

```sh
pnpm build:wasm
pnpm bench:sync -- --suite local --iterations 3 --output "$PWD/benchmark-results/local.json"
```

Each scenario scans and pushes the same 240 notes and one 8 MiB attachment.
The measured client enables admission counters before the scan. The receiver
uses its usual defaults and verifies every file. Compare medians across revisions.

| Scenario | Measured client | Workload |
| --- | --- | --- |
| CPU | Node/Wasm | Simulate overlapping digest jobs with a 10 ms main-thread stall |
| Disk | Node/Wasm | Add 12 ms of latency to overlapping reads |
| Combined | Node/Wasm | Apply both scan loads, then add 40 ms upload delay |
| Read-ahead | Rust native | Vary only the sequential planning window on the local filesystem |

Each simulated load adds a 2 ms delay per operation so jobs can overlap.
The combined scenario counts concurrent reads and digests separately. It enables all three controllers. Check the change counts to see which
controllers adjusted concurrency. Scan pressure ends before upload.
The 10 ms timer measures the largest event loop delay during the scan.
This synthetic measure cannot establish responsiveness on a real device.

Scan time and transfer time are separate. Note p95 is elapsed time from
transfer start through file completion. Charged bytes include both phases.
Planning reads include the EOF probe. Use the native cancellation and
snapshot replacement tests to check discarded reads on interrupted passes.

## Initial transfers

Build both Wasm modules with `pnpm build:wasm`. Run the comparison with a commit
from before the change. The same benchmark code runs on both revisions.

```sh
pnpm bench:sync:compare -- --suite initial-sync --base main --candidate HEAD --iterations 3 --output "$PWD/benchmark-results/initial.json"
pnpm bench:sync:compare -- --suite initial-latency --base main --candidate HEAD --iterations 3 --output "$PWD/benchmark-results/latency.json"
```

`initial-sync` measures upload to an empty server vault and download to an
empty filesystem on both Node/Wasm and Rust native, using 10,000 4 KiB notes.
For individual sizes, use `--scenario push-initial-notes-1k`,
`pull-initial-notes-50k` or `push-initial-mixed` (both directions support
1k, 10k, 50k and mixed). The mixed fixture also includes 100 10 MiB files.
The initial transfer suites use an indexed in-memory store on Node/Wasm.
ID and path lookups avoid scanning the whole vault. Both revisions use
the same indexes, including when seeding or verifying the remote.

Use `--suite initial-all` for a single comparison across all four sizes in both
directions on both clients, plus both Node/Wasm latency scenarios below.
This runs 18 scenarios per revision and iteration, each with a fresh vault.

`initial-latency` uses Node/Wasm, 1,000 notes and a 40 ms delay on each
body request and commit or listing. During push, 20 files are withheld
from the scan and saved through the vault event handler at fixed intervals
by number of background files completed.
`priorityEditP95Ms` measures save to local acknowledgement. The final
verification includes those files on an independent device.

The timing table covers the transfer in an authenticated session. Raw JSON
includes `scanAndTransferMs` (scan plus transfer, excluding fixture ordering),
transfer files/s and peak charged bytes. Node/Wasm also records HTTP and
commit request counts, items per request (including singles), and sampled RSS.
The initial sync table shows medians of these metrics. The HTTP stage count
includes control traffic for manifests. Both clients reuse their session
tokens across requests. Successful object and batch downloads stay binary.
Compare commits at each stage to isolate scheduling, HTTP and commit effects.
