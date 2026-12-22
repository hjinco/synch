# Sync tests

Run the commands below from the repository root after
`pnpm install --frozen-lockfile`. Use the pinned Bun and Rust versions,
wasm-bindgen, and cargo-nextest. The upgrade suite also needs Docker.

## Choose a test

| Scope | Where to add it | What runs |
| --- | --- | --- |
| Unit | Beside the implementation | One decision or component in isolation |
| Integration | [Shared cases](../simulation/runner/scenarios.json) | Rust simulation with virtual time and a Bun/SQLite worker, plus native and Wasm clients against local self-host and Cloudflare servers |
| Integration | [Native](integration/native/) | Rust clients with temporary vaults and persistent state using the adaptive CLI test build |
| Integration | [Sync](integration/sync/) | Transport faults, encrypted content, conflicts and recovery, including the legacy protocol |
| Integration | [Adaptive](integration/adaptive/) | Resource limits, migrations, offline drafts and native CLI interoperability using test builds |
| Integration | [Upgrade](integration/upgrade/) | Packaged API upgrades, disk and S3 storage, and recovery from a killed container |
| End to end | [CLI](e2e/cli/) | Real commands, a temporary vault, SQLite, file watching, process termination and restart |
| Simulation | [Rust host and runner](../simulation/README.md) | Fixed cases, generated schedules, fault injection, reduction and replay |

The [plugin cases](integration/adaptive/platform.test.ts) deliver synthetic
events to the plugin's actual change handler. They reopen Dexie over
fake-indexeddb and exercise Wasm against a local server. They cannot verify
event delivery by the installed Obsidian application or OS-level durability.

## Run a suite

| Command | Coverage |
| --- | --- |
| `pnpm test:integration` | All five integration commands below, including Docker |
| `pnpm test:integration:rust` | Shared cases on the Rust simulation host |
| `pnpm test:integration:native` | Every shared case with Rust native clients against Bun and the local Cloudflare Worker |
| `pnpm test:integration:sync` | Wasm integration, including shared cases |
| `pnpm test:integration:adaptive` | Adaptive and plugin integration |
| `pnpm test:integration:upgrade` | Upgrade from the cached latest API image, fetching it if absent |
| `pnpm test:e2e` or `pnpm test:e2e:cli` | CLI end to end |
| `pnpm test:simulation` | Host and runner tests plus 32 generated runs |

Set `SYNC_UPGRADE_MATRIX=1` for the [full upgrade matrix](../apps/api/README.md#docker-upgrade-checks).
Use `pnpm test:rust` for all Rust tests including doctests. Use `pnpm test`
for the ordinary JS/TS workspace suites and `pnpm test:turbo` to check CI
selection and coverage reporting.

The native and Wasm sync suites run up to three independent cases at once.
Each case creates its own encrypted vault and devices. A suite can share its
local server and login. A case that changes server versions owns its server.
The aggregate command builds each set of test bindings once.

Use `--max-concurrency 1` to run cases serially. This leaves each scenario's
own synchronization order intact. To investigate one case, use the same name
across hosts.

```sh
cargo run --locked --profile simulation -p sync-simulation-runner -- --case automatic-save
pnpm test:integration:native -t "shared sync / automatic-save"
pnpm test:integration:sync -t "shared sync / automatic-save"
pnpm test:integration:adaptive -t "shared sync / automatic-save"
pnpm test:integration:native --max-concurrency 1
```

## Write a regression

For shared cases, follow the [scenario format](../simulation/README.md#reproduce-a-user-report).
The [execution contract](../simulation/runner/scenario-contract.json) is read by
Rust, Wasm and native tests. See `four-ordered-editors` for a custom sync order,
`reopen-during-upload` and `delete-during-download` for in-flight actions, and
`save-during-peer-commit` for a save before a different device sends a commit.

1. Use an isolated account and synthetic vault data. Keep user files,
   credentials, and production endpoints out of tests and replay traces.
2. Specify the user actions and expected files independently of the sync
   implementation. Two devices can agree after losing the same edit.
   Check identity, pending work, and accepted changes where relevant.
3. Wait for observable progress or a transfer boundary. A passive check
   must leave a stalled client stalled. Make a manual sync, scan, retry,
   or restart an explicit action. Check the result before a fresh
   restore and before asking the existing devices to sync again.
4. Keep platform-specific faults in their host suite. Turn a reduced
   simulation failure into a [behavioral regression](../simulation/README.md#reproduce-a-user-report)
   that still applies if the scheduler changes.

### Add an action

Define the action and its required fields once in the [Zod schema](harness/scenario-schema.ts).
TypeScript infers the action union. Run `pnpm -C tests generate:actions` to
refresh the checked-in Rust enum, then implement the action on each host,
update the execution contract and add an example to the shared catalog.
Editing a scenario alone requires no generation. The sync suite rejects stale
Rust output, unknown fields and actions without a shared example.

## CI coverage

Run `pnpm -s ci:plan origin/main HEAD` to preview the checks for a branch.
[Turbo](../turbo.json) follows workspace dependencies and task inputs.
Files added to an existing suite or shared harness are picked up automatically.
When adding a suite or importing files across workspace boundaries, declare
the dependency in Turbo and cover it in the [routing tests](../scripts/ci-plan.test.mjs).
Run `pnpm ci:automation` to check these rules locally.

[CI selection](../scripts/ci-plan.mjs) runs on pull requests and pushes to
main. An unavailable comparison runs every suite. `CI Success` requires
every selected job to pass. Shared case changes select both the Rust
simulation and sync workflows. The simulation workflow explores more
schedules nightly and saves failing traces. The plugin release and API
deployment workflows reuse the sync integration and CLI checks.

[Coverage checks](../scripts/ci-sync-coverage.mjs) compare completed cases
against the catalog. The Rust simulation host runs every case. Native and
Wasm each run every case against both local API servers. Legacy Wasm runs
those marked `legacy`. The plugin and mixed
native/plugin hosts run selected cases. Missing required results fail the
job. An unsupported legacy case or a case outside the platform sample
does not count as a pass.
