# Testing sync across devices

Use synthetic files. Run the commands from the repository root after installing
the pinned Bun version and running `pnpm install --frozen-lockfile`.

## Reproduce a user report

Start in [regressions](runner/tests/regressions/) for engine behavior. Add a
test to the matching module or register a new module in `main.rs`. This single
Cargo integration target can only reach the public [World](host/src/harness.rs)
API. For example, [moves.rs](runner/tests/regressions/moves.rs) checks which
note owns a reused name after restart. Run one case by name or omit the filter
to run all regressions.

```sh
cargo nextest run --locked -p sync-simulation-runner --cargo-profile simulation --test regressions edited_move_keeps_history
```

Use `World::pair()` or `World::replicas(count)` and save the IDs returned by
`seed`. Reproduce the actions, including any explicit restart or recovery.
Check files on the interrupted device before resuming. Once the original
devices should agree, call `expect_files` or `expect_snapshot` with independent
expectations and compare IDs. Then call `expect_stable` to join a fresh device
and check another sync without extra writes.

Keep checks of event delivery and fault injection in the [host](host/src/harness/).
Keep precise storage and protocol invariants beside the component that owns
them. For example, the [block tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/moves.rs)
inspect the base revision during an interrupted entry commit and verify the
next transfer. A plugin load or unload belongs in the [plugin suite](../tests/integration/obsidian/).

### Runtime regression boundaries

| User behavior in the V3 simulation | Checks kept in the runtime |
| --- | --- |
| [Moves and conflicts](runner/tests/regressions/conflicts.rs) cover both edit orders, conflict copies, note history and restart after publication. | Base revisions during journal writes, locks, content references and transfer requests. |
| [Folder exclusions](runner/tests/regressions/exclusions.rs) cover the files visible before and after reopening with a different selection. | Deferred markers, targeted requests and queue priority. |
| [Lost replies](runner/tests/regressions/receipts.rs) cover later saves, moves and deletions without duplicate uploads. | Exact commit envelopes, targeted echoes, expired receipts and retries with limited resources. |
| [Recovery](runner/tests/regressions/recovery.rs) covers notes on disk before resuming, including ambiguous edits that must stay local. | Authenticated installation, omitted listings, writer permissions and failure at a specific store operation. |

Use `reopen_excluding` for saved folder settings, `set_prefer_remote` for a
device's conflict policy and `pair_with_other_files` to sync file types such
as `.txt` on all devices. A merge test needs a shared version in history.
Publish the common text as an update to a draft before editing offline.
Keep V2 protocol cases in the runtime since this host negotiates V3.

## Share a case across clients

When the same behavior needs coverage on multiple clients or servers, add
one case to [scenarios.json](runner/scenarios.json). The Rust runner uses
the same [SyncRuntime](../crates/sync-runtime/src/application/runtime.rs) as
native and Wasm. Its [host](host/src/session.rs) supplies an in-memory vault
and store, a virtual clock and a Bun/SQLite server worker. The
Wasm tests start independent sessions with in-memory vaults and stores against
local self-host and Cloudflare servers. Native CLI tests use temporary
on-disk vaults. The [headless plugin](../tests/integration/obsidian/platform.test.ts)
also reads the same file for cases without transport interruptions. In
`edit-after-offline-restart`, all four hosts check that moving a note,
reopening the vault, editing the moved note and reusing the original
path preserves the correct history.

```sh
cargo run --locked --profile simulation -p sync-simulation-runner -- --case reuse-moved-name
cargo run --locked --profile simulation -p sync-simulation-runner -- --case all

pnpm test:integration:cli -t "shared sync"
pnpm test:integration:wasm -t "shared sync"
pnpm test:integration:obsidian -t "shared sync"
pnpm test:integration:interop -t "shared sync / independent-offline-restarts"
```

Append ` / reuse-moved-name` to the CLI, Wasm or Obsidian filter to run that case alone.

1. Give the case a unique `name`. Reserve `all` for the runner. Use `legacy: true`
   to also check a behavior supported by the legacy server.
2. Set `initial` to the files all devices start with. Each file has a `path`
   and `content` as UTF-8 text or an array of bytes. By default the editors
   are `a` and `b`. Use a list of at least two distinct names for any number
   of devices, such as `"devices": ["laptop", "tablet", "desktop", "phone"]`.
   A number from 2 to 26 is shorthand for consecutive letters starting at `a`.
3. List `actions` in order. Each names a declared `device` and an `op`.
   Use `write` with `path` and `content` to create or update, `rename` with
   `from` and `to` to move, and `delete` with `path` to remove. `reopen` reloads
   the same vault and store. `loseCommitReply` syncs that device, interrupts
   it after the server accepts a change and reopens it offline.
   Use `renameDuringTransfer`, `deleteDuringTransfer` or `reopenDuringTransfer`
   with the same fields as the ordinary action and a `transfer` direction.
   For `upload`, queue a save on that device. For `download`, save on another
   device and use `publish` there to sync it while the others stay offline.
   The test holds the first binary upload before dispatch or the first
   successful ciphertext download before delivery. It fails if there is
   no such request. A move or removal changes disk during that pause and
   a scan picks up the change. A restart interrupts the transfer and checks
   the files before resuming. See `rename-during-download` for an example.

   In `together` mode, `writeDuringCommit` starts a sync on `sender` and
   saves `path` and `content` on a different `device` immediately before
   sending the first commit. Queue a change on the sender first. The test
   fails if the sender never reaches a commit.
4. Set `sync` to a list containing each device once, for example
   `["phone", "desktop", "laptop", "tablet"]`. Each editor publishes in
   that order before the others catch up. The `a-first` and `b-first` shortcuts
   put the named editor first and keep the remaining devices in declaration
   order. Use `together` when any order should give the same result. Hosts
   can interleave transfers differently. In `automatic` mode all devices
   stay connected. Use one `write`, or a `writeUnnoticed` optionally followed
   by `manualSync` on that device. The [shared contract](runner/scenario-contract.json)
   defines device shorthand, action sequences and sync order.
5. Specify the exact final files in `expected`. Set `from` to an initial path
   to require that file's identity, even for an unchanged file. Omit `from`
   for a new identity. Use `[]` for an empty vault. Set `changes` to the
   expected server cursor increase since seeding, including accepted changes
   with lost replies. A batch can contain multiple changes.

Each shared test [checks the original replicas](../tests/README.md#observe-a-replica)
before joining a fresh device. It then verifies that another sync keeps file
identities and contents intact and causes no additional uploads or commits.

## Control a transfer

For a precise schedule, use [World](host/src/harness/replicas.rs) in Rust
or [SyncWorld](../tests/harness/world.ts) in Wasm tests. Assertions
like `expect_files` and `expectFiles` read the current replicas. Call `converge`
explicitly when a test should let devices catch up.

- Use `start_watching` before online edits. The runtime registers the watcher,
  scans offline changes and starts the session. A manual command runs a scan
  and a transfer. Use directional `push` and `pull` only for setup, explicit
  catch-up or experiments that require a particular transfer.
- The [event loop](host/src/harness/events.rs) delivers registered timers and
  socket events. Use `write`, `rename` or `delete` for a burst of edits, then
  `advance_by(ms)` to run callbacks due by a deadline or `run_until_idle` to
  drain them. I/O triggered by a callback runs to completion and can advance
  the clock past the deadline. `write_online` combines one save and a drain.
  Waiting never initiates a scan or injects a missing notification.
- `drop_connection` loses the socket and lets the application schedule a
  reconnect. `stop_watching` stops a device until `watch` is called again.
  The server queues a cursor hint for each connected listener on acceptance,
  even when the writer loses the reply.
- Rust [interruptions](host/src/harness/faults.rs) target one device and
  operation. After an I/O error, `retry` drives the failed batch.
- Use `write_unnoticed`, `rename_unnoticed` or `delete_unnoticed` to change
  disk without a watcher event. `notify_rename` delivers a delayed event.
  Use [cancel_upload or cancel_after_install](host/src/harness/boundaries.rs)
  to stop at a specific operation and keep the vault open. Both fail if
  the requested operation never occurs.
- Wasm [network controls](../tests/harness/controls.ts) can hold an
  upload, commit or download while a user action runs. Use `during` to
  release the request even when the action fails.

```sh
cargo nextest run --locked -p sync-simulation-host -p sync-simulation-runner --cargo-profile simulation
```

## Explore schedules and replay failures

```sh
cargo run --locked --profile simulation -p sync-simulation-runner -- 1 32
cargo run --locked --profile simulation -p sync-simulation-runner -- --race-edits 1 32
cargo run --locked --profile simulation -p sync-simulation-runner -- --race-edits --record 42 /tmp/synch-42.json
cargo run --locked --profile simulation -p sync-simulation-runner -- --replay /tmp/synch-42.json
```

The two numbers select the first seed and count. `--race-edits` also edits
files during transfers. Local ranges stop at the first failure by default.
`pnpm test:simulation` and the PR workflow run seeds 1–32 in each mode.

The [nightly workflow](../.github/workflows/sync-simulation.yml) divides
10,000 seeds among four shards, two per mode. Each shard runs batches of
250 with `--keep-going`. The runner continues after a failed scenario and
retries a broken worker once per batch. A second worker failure, a worker
failure during reduction or a trace I/O failure stops the shard. The log
and job summary identify the commit, mode, ranges, last passing seed,
failures and any unrun tail. Exit code 3 signals a completed batch with
failures. The next batch still runs and the job stays failed.

Look under `target/simulation-failures` or `SYNCH_SIMULATION_OUTPUT` for
`ordinary/<seed>/original.json` or `race-edits/<seed>/original.json`.
Repeated attempts get separate directories. The runner groups equal
failures within a batch and attempts to shrink the first example of each.
Try `reduced.json` beside that original first. Replay checks the recorded
schedule and can report a mismatch if scheduling has changed.

Turn the smallest reproducing sequence into a regression test using device
actions and observable outcomes. Keep random seeds and scheduler choices in
diagnostic traces.
