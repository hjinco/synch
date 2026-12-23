# Shared sync simulation

The correctness tests and the [sync benchmarks](../benchmarks/sync/README.md)
both depend on this directory. Keep test assertions, workload selection and
report formatting in the drivers.

| Change | Location |
| --- | --- |
| Virtual clock, network, vault, store, faults or remote adapters | [Rust host](host/src/lib.rs) |
| Datasets, actions and expected outcomes | [Versioned catalog](scenarios/catalog.json), read by [Rust](host/src/scenario.rs) and [TypeScript](scenarios/catalog.ts) |
| Network, disk, memory and server profiles | [Environment files](environments/) and [loader](config/environment.ts) |
| Device orchestration and assertions | [World](../tests/simulation/harness/src/lib.rs) |
| Seed generation, replay and fixed regressions | [Explorer](../tests/simulation/explorer/) and [regressions](../tests/simulation/regressions/) |
| Timed Rust workloads | [Benchmark worker](../benchmarks/sync/simulation/src/workload.rs) |
| Command parsing, plans, execution, measurements and reports | [CLI](../benchmarks/sync/src/cli/), [planning](../benchmarks/sync/src/planning/), [runners](../benchmarks/sync/src/runners/), [measurement](../benchmarks/sync/src/measurement/) and [reporting](../benchmarks/sync/src/reporting/) |

The harness enables the host's `correctness` feature to choose the order
of ready operations. The benchmark worker uses the host's `api` feature and
advances virtual time according to the selected profile. The memory remote
keeps simulated data in process. The API remote runs the Bun engine through
local pipes and uses temporary SQLite files. Both drivers use fresh vault keys.

## Race an edit against reconciliation

Use [World::during_scan](../tests/simulation/harness/src/scan_race.rs) for a
local scan without simultaneous transfers. The driver fails if the scan
finishes before reaching the requested stage. It can stop at the first
listing page, the next page, during the first file read, after that read,
or immediately before or after the first local transaction. A cached file
can skip the read. At `Reading` the host detects a change to the immutable
file being read, even if size and mtime match. At `ReadComplete` the reader
has accepted the original bytes and no longer checks for changes.

```rust
let mut world = World::pair()?;
let ids = world.seed(&[("note.md", b"base")])?;
world.write_unnoticed(0, "note.md", b"draft");
let scanned = world.during_scan(
    0, ScanStage::BeforeCommit, ScanEdit::Save("note.md", b"final"),
    Watcher::Concurrent, ScanEnd::Complete,
)?;
assert_eq!(scanned.expect_files(&[("note.md", b"draft")])?, ids);
assert_eq!(world.expect_local(0, &[("note.md", b"final")])?, ids);
```

The returned snapshot captures local paths, content hashes, identities and
pending changes before any watcher runs. `expect_local` also checks the current
disk metadata and contents of included paths. Excluded drafts can remain in
the index. Neither check synchronizes devices. See the
[fixed regressions](../tests/simulation/regressions/cases/scan_races.rs) for
publication and recovery checks.

| Watcher | Delivery |
| --- | --- |
| `Concurrent` | Submit behind the running scan |
| `Delayed` | Deliver after the scan stops |
| `Duplicate` | Both deliveries for one disk edit |
| `Missed` | No delivery |

`Cancel` drops the scan while keeping the session. `Restart` drops the scan
and any queued notification, preserves committed transactions, and reopens
before delayed delivery. Filtered notifications do not count as deliveries.
Recovery scans are explicit.

The explorer's `--race-edits` mode also generates scan trials. The trace
stores the planned edits under `scenario.scans` and actual boundary hits,
pre-watcher pending counts and delivered notifications under `activity.scans`.
Each trial checks the local index before allowing recovery. A missed save
after reading can have the same size and mtime as the cached version.
In that case the trial checks the working copy, then verifies that a later
rename publishes the saved bytes with the original identity.

## Offline edits across reconnects

The [Explorer](../tests/simulation/explorer/src/scenarios/rounds.rs) runs
extra rounds in a separate vault for two kinds of generated schedules.
`RenameFirst` rotates ownership of three folders between offline editors.
`Overlap` combines private edits with competing saves to one binary file
on two to five devices. Each round checks the expected files before
rescanning. The trace includes the edits and reconnect order. Replay also
accepts older traces without rounds.

Run the binary conflict workload directly for a specific range of seeds
with the same environment variables used by the former runtime test.

```sh
SYNCH_TEST_SEED=7 SYNCH_TEST_SEEDS=1 cargo nextest run --locked -p sync-simulation-explorer --cargo-profile simulation seeded_conflicts
```

V2 tests in [sync-runtime](../crates/sync-runtime/src/test_support/sync/roundtrip/)
still exercise local-only conflict copies, single-entry pages, reversed batch
replies and interruptions at internal storage boundaries.

## Recover V2 data on V3

Use [`World::seed_legacy`](../tests/simulation/harness/src/legacy.rs) for an
existing server snapshot. Each new V3 replica downloads the encrypted whole
files and verifies their original identities. `World::from_legacy` also opens
a matching device checkpoint. Its [records](host/src/control/legacy.rs) can
contain stored files, retained deletions and unsent creates, saves, renames
or deletions. Only that device sees unsent changes.

The worker imports ciphertext and metadata when the vault opens. Every
session and every subsequent write uses V3. `World::writes` reports the server
cursor, V3 upload requests and V3 commit replies. Only the cursor includes
the imported revisions. See the [recovery](../tests/simulation/regressions/cases/legacy.rs)
and [history](../tests/simulation/regressions/cases/history.rs) scenarios.
Keep V2 writer, dispatch and lost-reply tests in
[sync-runtime](../crates/sync-runtime/src/application/blocks/tests/scheduled/upgrade.rs).

## Reproduce a schedule

Run from the repository root. Use a fresh output path for each recording.

```sh
pnpm explore:sync -- --env simulation/environments/mobile.json --memory-mib 96 -- --record 7 /tmp/synch-7.json
cargo run --locked --profile simulation -p sync-simulation-explorer -- --replay /tmp/synch-7.json
```

The previous `pnpm -C benchmarks/sync explore` command and
`benchmarks/sync/environments/*.json` profile paths remain supported.
Benchmark replay files have a separate [replay command](../benchmarks/sync/README.md#inject-a-fault-and-replay-it).

Use `pnpm test:simulation` for correctness and `pnpm -C benchmarks/sync test`
for the benchmark definition and report tests.
