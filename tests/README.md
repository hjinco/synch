# Sync tests

Run the commands below from the repository root after
`pnpm install --frozen-lockfile`. Use the pinned Bun and Rust versions,
wasm-bindgen, and cargo-nextest. The upgrade suite also needs Docker.

## Choose a test

| Scope | Where to add it | What runs |
| --- | --- | --- |
| Unit | Beside the implementation | One decision or component in isolation |
| Engine regression | [Rust regressions](../simulation/runner/tests/regressions/) | Deterministic edits, interruptions, conflicts and recovery through the public simulation host |
| Integration | [Shared cases](../simulation/runner/scenarios.json) | Rust simulation with virtual time and a Bun/SQLite worker, plus native and Wasm clients against local self-host and Cloudflare servers |
| Integration | [CLI](integration/cli/) | Rust clients with temporary vaults and persistent state using the adaptive CLI test build |
| Integration | [Wasm](integration/wasm/) | Transport faults, encrypted content, conflicts and recovery, including the legacy protocol |
| Integration | [Obsidian](integration/obsidian/) | Headless plugin lifecycle, migrations, offline drafts and snapshots |
| Integration | [Interop](integration/interop/) | CLI, Wasm and plugin interoperability across clients and server versions |
| Integration | [Transfer](integration/transfer/) | Upload and download batches, resource limits, cancellation and retries |
| Integration | [Upgrade](integration/upgrade/) | Packaged API upgrades, disk and S3 storage, and recovery from a killed container |
| End to end | [CLI](e2e/cli/) | Real commands, a temporary vault, SQLite, file watching, process termination and restart |
| End to end | [Obsidian](e2e/obsidian/) | Synchrun in desktop Obsidian and the Android app, using a fresh profile and vault |
| Simulation | [Rust host and runner](../simulation/README.md) | Fixed cases, generated schedules, fault injection, reduction and replay |

The [plugin cases](integration/obsidian/platform.test.ts) run the same
[sync application](../apps/obsidian-plugin/src/app/sync-application.ts) as
the installed plugin. A [test vault](../apps/obsidian-plugin/src/test-support/plugin-vault.ts)
provides files, the Obsidian index, events and device-local settings and secrets.
Each load verifies its saved session against a local server, opens Dexie over
fake-indexeddb and runs the production Wasm client. A reload retains the
vault and database. Use `pnpm test:integration:obsidian -t "plugin lifecycle"`
to exercise startup, offline edits, path changes and unload. Event delivery
by the installed Obsidian application and OS-level durability require E2E tests.

## Run a suite

| Command | Coverage |
| --- | --- |
| `pnpm test:integration` | All seven integration commands below, including Docker |
| `pnpm test:integration:runtime` | Shared cases on the Rust simulation host |
| `pnpm test:integration:cli` | Every shared case with Rust native clients against Bun and the local Cloudflare Worker |
| `pnpm test:integration:wasm` | Wasm integration, including shared cases |
| `pnpm test:integration:obsidian` | Headless plugin integration, including supported shared cases |
| `pnpm test:integration:interop` | Cross-client recovery, replica pulls and server transitions |
| `pnpm test:integration:transfer` | Batching, transfer limits and recovery |
| `pnpm test:integration:upgrade` | Upgrade from the cached latest API image, fetching it if absent |
| `pnpm test:e2e` or `pnpm test:e2e:cli` | CLI end to end |
| `pnpm test:e2e:obsidian` | Build once and run both settings checks and the cross-device test |
| `pnpm test:e2e:obsidian:sync` | Desktop ↔ Android edits, moves, deletions and restart recovery on a local server |
| `pnpm test:e2e:obsidian:desktop` | Desktop Obsidian only |
| `pnpm test:e2e:obsidian:android` | Android emulator only |
| `pnpm test:simulation` | Host and runner tests plus 32 generated runs in each of two modes |

### Obsidian setup

These opt-in tests use Node 24 and the [e2e runner](https://github.com/e2e-inc/e2e)
with UI locators. They need no personal account, AI provider or running sync
server. The build clears `OBSIDIAN_PLUGIN_DIR` to keep the configured development
vault untouched. Each test uses new profiles and temporary vaults.

The desktop and Android settings checks verify the signed-out UI and the
default loopback URL. Each saves a new URL with a trailing slash, checks
normalization, tries an unsupported FTP URL and verifies that the last valid
URL survives an app restart.

The [cross-device test](e2e/obsidian/sync.e2e.ts) needs both environments below.
It starts a loopback server with a disposable account and password-protected
remote vault. Android reaches the same server through `adb reverse`. A test-only
companion signs in separately on each device using the email API, so browser
device authorization is outside this test. The unmodified Synchrun plugin
connects through its password dialog on both devices. The test shares one
disposable vault across these steps so that each change builds on the last.

1. Try an incorrect vault password on desktop, check the error and retry
   successfully. Connect Android to the same vault.
2. Create `Roundtrip.md` through the desktop Obsidian Vault API, edit it in
   the Android editor and verify the saved text on both devices.
3. Move the note to `Archive/회의 기록.md` on desktop. Check that Android has the
   edited content at the new path and no duplicate.
4. Trash the note, wait for it to disappear on Android, then reuse the same
   path with new Unicode Markdown and verify the replacement.
5. Stop Android Obsidian, create a note with an embedded PNG on desktop and
   reopen Android. Check the note text and the exact attachment bytes.

Only the initial fixture is pushed to Android. No step triggers a manual sync.

- **Desktop** uses the Obsidian 1.15.1 executable in `/Applications/Obsidian.app`
  by default. Set `OBSIDIAN_EXECUTABLE` to the absolute path of another installation's
  binary. On Linux use `xvfb-run -a pnpm test:e2e:obsidian:desktop` without a display.
- **Android** needs a JDK, hardware virtualization and `ANDROID_HOME` pointing
  to an SDK with command-line tools under `cmdline-tools/latest`. Install
  `platform-tools`, `emulator` and `system-images;android-35;google_apis;arm64-v8a`
  with `sdkmanager` on Apple silicon. Use `x86_64` for Intel or AMD.
  Keep port 5582 free. The runner creates a temporary Pixel 6, downloads
  the official Obsidian 1.15.1 APK, verifies its SHA-256 and installs it.
  Set `OBSIDIAN_APK` to the absolute path of a local copy to skip downloading.
  File access is granted only in that emulator, which is removed after the run.

The manual [Obsidian E2E workflow](../.github/workflows/obsidian-e2e.yml)
runs all three jobs independently. Local failure traces and screenshots are in
`tests/e2e/obsidian/.e2e/{desktop,android,sync}/results/`.

### Other suites

Set `SYNC_UPGRADE_MATRIX=1` for the [full upgrade matrix](../apps/api/README.md#docker-upgrade-checks).
Use `pnpm test:rust` for all Rust tests including doctests. Use `pnpm test`
for the ordinary JS/TS workspace suites and `pnpm test:turbo` to check CI
selection and coverage reporting.

The native and Wasm sync suites run up to three independent cases at once.
Each case creates its own encrypted vault and devices. A suite can share its
local server and login. A case that changes server versions owns its server.
The aggregate command builds each set of test bindings once. CLI, Obsidian,
interop and transfer share the `build:adaptive` build and
[client helpers](harness/clients/).

Use `--max-concurrency 1` to run cases serially. This leaves each scenario's
own synchronization order intact. To investigate one case, use the same name
across hosts.

```sh
cargo run --locked --profile simulation -p sync-simulation-runner -- --case automatic-save
pnpm test:integration:cli -t "shared sync / automatic-save"
pnpm test:integration:wasm -t "shared sync / automatic-save"
pnpm test:integration:obsidian -t "shared sync / automatic-save"
pnpm test:integration:cli --max-concurrency 1
```

## Write a regression

For an engine regression, follow the [Rust workflow](../simulation/README.md#reproduce-a-user-report).
Use the [shared format](../simulation/README.md#share-a-case-across-clients)
when the same actions and outcomes matter across multiple implementations.
The [execution contract](../simulation/runner/scenario-contract.json) is read by
Rust, Wasm, native and plugin tests. The [action runner](harness/scenarios.ts)
executes edits on a `TestDevice` for each participant. The
[Wasm](integration/wasm/wasm-scenario.ts),
[native](harness/clients/native-device.ts) and
[plugin](harness/clients/plugin-device.ts) implementations own their
sessions across restarts. The plugin runs every case using only ordinary
edits, reloads, missed events and manual sync. Transport interruptions
require the native or Wasm adapter. The runner checks all participants
and required controls before making the first edit.

See `four-ordered-editors` for a custom sync order,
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

### Observe a replica

Collect a [replica observation](harness/observations.ts) before joining a fresh
device or asking for another sync. `expectReplicas` accepts captured state and
fixture bytes. It checks the expected cursor, local file hashes, one ID per
path and outstanding work. `expectIdentities` checks which original file each
ID belongs to. A missed save should fail these checks even when it happened
on every device.

The native test build reads SQLite in a read-only transaction without loading
credentials or opening an API client. The Wasm and plugin observers read the
store and separately check the file index. The native watcher must converge
before shutdown. In ordered and concurrent one-shot runs, `catchUp` explicitly
pulls later revisions on clients whose commands have already exited.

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
every selected job to pass. Editing only a Rust regression selects Rust and
simulation checks without expanding the platform matrix. Shared case changes select both the Rust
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
