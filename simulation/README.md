# Testing sync across devices

Use synthetic files. Run the commands from the repository root after installing
the pinned Bun version and running `pnpm install --frozen-lockfile`.

## Reproduce a user report

Add one case to [scenarios.json](runner/scenarios.json). The Rust runner drives
the sync scheduler with a virtual clock and the Bun/SQLite server worker. The
Wasm tests start independent sessions with in-memory vaults and stores against
local self-host and Cloudflare servers. Native CLI tests use temporary
on-disk vaults. All three hosts read the same file.

```sh
cargo run --locked --profile simulation -p sync-simulation-runner -- --case reuse-moved-name
cargo run --locked --profile simulation -p sync-simulation-runner -- --case all

pnpm test:integration:native -t "shared sync"
pnpm test:integration:sync -t "shared sync"
```

Append ` / reuse-moved-name` to either test filter to run that case alone.

1. Give the case a unique `name`. Reserve `all` for the runner. Use `legacy: true`
   to also check a behavior supported by the legacy server.
2. Set `initial` to the files all devices start with. Each file has a `path`
   and `content` as UTF-8 text or an array of bytes. By default two devices
   go offline. Set `devices` to 3 for a third editor (`c`) in `together` mode.
3. List `actions` in order. Each names a `device` (`a`, `b` or `c`) and an `op`.
   Use `write` with `path` and `content` to create or update, `rename` with
   `from` and `to` to move, and `delete` with `path` to remove. `reopen` reloads
   the same vault and store. `loseCommitReply` syncs that device, interrupts
   it after the server accepts a change and reopens it offline.
   In `together` mode, `writeDuringCommit` starts a sync on `sender` and
   saves `path` and `content` on a different `device` immediately before
   sending the first commit. Queue a change on the sender first. The test
   fails if the sender never reaches a commit.
4. Choose `sync` as `a-first`, `b-first`, `together` or `automatic`. Use
   `together` when any order should produce the same result. The hosts can
   interleave transfers differently. In `automatic` mode the two devices
   stay connected. Use one `write`, or a `writeUnnoticed` optionally followed
   by `manualSync` on that device. The [shared contract](runner/scenario-contract.json)
   defines device counts, action sequences and sync order.
5. Specify the exact final files in `expected`. Set `from` to an initial path
   to require that file's identity, even for an unchanged file. Omit `from`
   for a new identity. Use `[]` for an empty vault. Set `changes` to the
   expected server cursor increase since seeding, including accepted changes
   with lost replies. A batch can contain multiple changes.

All three hosts check the devices before joining a fresh replica. They also check
that another sync leaves file identities and contents intact and causes no
additional uploads or commits.

## Control a transfer

For a precise schedule, use [World](host/src/harness/replicas.rs) in Rust
or [SyncWorld](../tests/harness/world.ts) in Wasm tests. Assertions
like `expect_files` and `expectFiles` read the current replicas. Call `converge`
explicitly when a test should let devices catch up.

- Rust [interruptions](host/src/harness/faults.rs) target one device and
  operation. After an I/O error, `retry` drives the failed batch.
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
files during transfers. The runner saves failing traces in
`target/simulation-failures` or `SYNCH_SIMULATION_OUTPUT`. If reduction
succeeds, try the smaller `*-reduced.json` first. Replay checks the recorded
schedule and can report a mismatch if scheduling has changed.

Turn the smallest reproducing sequence into a regression test using device
actions and observable outcomes. Keep random seeds and scheduler choices in
diagnostic traces.
