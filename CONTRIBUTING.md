# Contributing to Synch

Thanks for your interest in Synch. Bug reports, fixes, documentation, ideas,
and pull requests are all welcome.

There is no strict contribution format. Follow the conventions that already
exist in the part of the repository you are changing, and explain enough
context for someone else to understand the change.

## Issues or pull requests?

For small, well-understood changes—such as fixing a bug, correcting a typo, or
making a focused improvement—feel free to open a pull request directly.

For new features or changes that could significantly affect the user
experience, API, authentication, encryption, or sync behavior, opening an
issue first is usually the better choice. It gives us a chance to discuss the
problem, the desired behavior, and the general direction before you spend time
implementing something that may not fit the project.

This is a preference, not a gate. If you already have a feature implemented,
you are welcome to open a pull request directly. It will be reviewed in good
faith, and we can discuss adjustments or alternatives as part of the review.

If you are unsure, open an issue or a draft pull request—either is a good way
to start a conversation.

Changes involving encryption, authentication, vault files, or sync behavior
deserve extra care. Please avoid including real vault contents, credentials,
tokens, or other sensitive information in issues and pull requests.

## Pull requests

There is no required PR template. A useful description usually covers:

- what changed and why;
- how the change was tested; and
- anything that may need special review or follow-up.

Small, focused pull requests are easier to review, but unfinished work and
drafts are welcome when sharing an approach or getting early feedback.

Thanks for helping make Synch better.

## Lint

Install the Bun version in `.bun-version` on your PATH for lint and type checks.
CI reads the same file with `oven-sh/setup-bun`. Use pnpm to install dependencies
and run workspace scripts.

On a fresh checkout, run `pnpm build:wasm` and `pnpm -C apps/api cf-typegen`
to generate the types used by the linter. Then run `pnpm lint` for type-aware
Bun lint checks across the workspace. Bun reads the rules and exclusions from
`.oxlintrc.json`.
Warnings and errors both fail the command. Generated bundles and the generated
route tree are excluded. Test assertions often inspect mock methods without
calling them, so test files skip the unbound method rule.

Run `pnpm lint:obsidian` to apply the full recommended preset from
`eslint-plugin-obsidianmd` to the plugin and its shared runtime. This check
works before building Wasm because the release source includes `bindings.d.ts`
and `vault-bindings.d.ts`. When changing the Wasm API, run `pnpm build:wasm`
and commit any changes to these declarations. Plugin CI lints before the build
and checks that the regenerated declarations match. Run `pnpm lint:all` for
both checks.

## Type checking

Run `pnpm typecheck` to check every package with `bun check`. The API generates
Cloudflare types before checking the server and web projects. The plugin checks
its source and test projects separately.

The plugin build runs the same Bun source check before bundling with esbuild.
The API and sync test kit use the TypeScript 5 compiler API to inspect source
files. The Obsidian ESLint parser also requires TypeScript 5.

## API lockfile

Change API dependencies from the repository root with `pnpm --filter @synch/api add`
or by editing `apps/api/package.json`. Running an install inside `apps/api` uses
the standalone template's build permissions and lockfile.

After changing API dependencies, run `pnpm install` at the workspace root,
then `pnpm sync:api-lockfile`. The standalone lockfile in `apps/api` keeps
the versions selected by the workspace for the API, including its build and
test tools. When upgrading pnpm, update `packageManager` in both manifests.
The sync command copies the pinned package manager and its platform binaries
from the root lockfile without installing packages.
Run `pnpm check:api-lockfile` to verify the result without changing it.

## Build the sync runtime

Install rustup. The repository pins Rust and the Wasm target in
`rust-toolchain.toml`. From the workspace root, run:

```sh
cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm install --frozen-lockfile
pnpm build:wasm
```

The plugin build and dev commands regenerate only the production modules.
`pnpm build:wasm` also builds the runtime with the `test-support` feature in
`packages/sync-runtime/tests/wasm` and generates the crypto fixtures. Import
test engines and their content runtimes from `@synch/sync-runtime/testing`
so they share the same Wasm instance. Check production exports and the bundled
modules with `pnpm exec node scripts/check-sync-bundle.mjs apps/obsidian-plugin/dist/main.js`
after building the plugin.

Build the native CLI with `pnpm build:cli`.
Before running tests, type checks or benchmarks directly, run `pnpm build:wasm`
after cloning, switching revisions or changing Rust. Restart a running dev
server after Rust changes. API-only development does not require Rust.

## Run Rust tests

Install [cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/)
once with `brew install cargo-nextest` on macOS or
`cargo install cargo-nextest --locked` with Cargo.

Run `pnpm test:rust` from the workspace root to run unit and integration
tests with nextest, followed by doctests with Cargo. For a shorter feedback
loop, select a package, target and test name directly.

```sh
cargo nextest run --locked -p sync-runtime --lib scheduled::stale
```

For the CLI subset, see [CLI development](apps/cli/README.md#development).

## Prepare the Obsidian release source

Install the Rust tools above. Use Node 24, the pnpm version in `package.json`,
the Bun version in `.bun-version`, Git and tar.
Run these commands from the monorepo root after committing the changes you
want to review. Both commands read the source at `HEAD`. Local edits, ignored
files and the plugin's local `.env` stay out of the export.

```sh
pnpm check:release
pnpm release:source dist/obsidian-source
```

Both commands build the plugin twice in temporary directories. One build uses
the original workspace. The other uses the plugin and its transitive workspace
dependencies. The exporter keeps the full lockfile to preserve exact dependency
versions. Entries for omitted projects can therefore still appear in the lockfile.

The commands compare the SHA-256 hashes of `main.js`, `manifest.json` and
`styles.css`. The check also runs lint, type checks and tests in the reduced
workspace. The export writes the verified source to a new directory of your
choice. Neither command creates a branch, tag or GitHub release.

The default public endpoint is `https://api.synch.run`. To reproduce a release
with a different endpoint, set `API_BASE_URL` to the same public HTTPS origin
used for that release. The export records this value and the source commit in
`release-source.json`.

### Build an exported copy

Use Node 24, the pnpm version in `package.json` and the Bun version in
`.bun-version`. From the exported root, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build
```

The build writes all three distribution files to the root and uses the recorded
endpoint even when local environment variables differ. The export includes
the two JavaScript modules with embedded Wasm. The exporter rebuilds them
from the included Rust sources and compares their SHA-256 hashes and those
of their TypeScript declarations before publishing the source.

To rebuild Wasm yourself or generate fixtures for `pnpm lint`, `pnpm typecheck`
and `pnpm test`, install the Rust tools described above and run `pnpm build:wasm`.
Run `pnpm build` again to bundle the regenerated modules. Obsidian's own
review still needs a separate preview scan.

## Publish the Obsidian plugin

Run **Release Obsidian plugin** from `main`. Choose the version bump and whether
this is a prerelease. Keep `OBSIDIAN_PLUGIN_API_BASE_URL` set to the public
HTTPS origin. Add user-facing changes to the pending plugin notes before
dispatching. The workflow requires at least one note.

The workflow runs sync E2E, prepares the version and attributed release notes,
then checks the exported workspace and compares the builds. It pushes three
refs atomically. The `main` commit contains the updated metadata and a copy of
the published notes. The `release/obsidian` commit follows the previous snapshot
and records the original commit in `release-source.json`. The version tag points
to that snapshot. Keep the release branch under workflow control.

The workflow attests the three verified files and the source record. It uploads
the files to a draft, downloads them for comparison and publishes only after
they match. Check the first release in the Obsidian developer dashboard to
confirm the production review uses the tagged source.

### Recover an interrupted release

- If the push failed because `main` advanced, dispatch again from the new tip.
  The atomic push leaves all three refs unchanged on rejection.
- If the refs landed, use **Re-run failed jobs** on the same Actions run.
  It checks the run ID and original commit, rebuilds with the recorded endpoint
  and verifies the tagged tree and artifact digest. It resumes a partial draft
  or checks an already published release without changing its files.
- If a tag or digest conflicts, investigate the mismatch before continuing.
  Never move a published tag to recover a run.

### Rehearse a release

**Release Obsidian plugin** rehearses the selected commit alongside Sync E2E.
Both checks must pass before the release job updates version metadata or pushes tags.

Run `bash .github/scripts/test-obsidian-release.sh` to rehearse against a local
Git remote. The rehearsal uses the committed source at `HEAD`.
