---
name: obsidian-plugin-release-notes
description: Check and update Synch Obsidian plugin release notes before opening or updating a PR or committing directly to main. Use for plugin changes, Rust sync and vault crypto crates compiled to Wasm, TypeScript host packages, and plugin build or release changes, even when apps/obsidian-plugin is untouched.
---

# Obsidian Plugin Release Notes

Maintain one cumulative `apps/obsidian-plugin/release-notes/next.md` for the upcoming release. Review the whole PR once and reassess new behavior on follow-up commits. For direct commits to `main`, review the changes being committed.

## Check what reaches Obsidian

1. Check `git status --short`, `git diff --name-only` and `git diff --cached --name-only`. For PRs also run `git diff --name-only origin/main...HEAD` using the actual PR base if different. Inspect the relevant diffs, including intended uncommitted changes. Keep unrelated working tree changes out of the notes.
2. Trace changes through the plugin's production dependencies. Use `scripts/build-sync-wasm.mjs`, Cargo manifests, `apps/obsidian-plugin/package.json` and `scripts/obsidian-release/export.mjs` to verify the paths as they evolve.

   | Area | Paths to review |
   | --- | --- |
   | Plugin and TypeScript host | `apps/obsidian-plugin`, `packages/sync-client`, `packages/sync-runtime`, `packages/sync-transport`, `packages/vault-crypto` |
   | Rust sync engine and Wasm bridge | `crates/sync-runtime-wasm` and its dependencies `crates/sync-runtime`, `crates/sync-content`, `crates/sync-platform` |
   | Separate vault crypto Wasm module | `crates/vault-crypto` |
   | Build and dependencies | `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `scripts/build-sync-wasm.mjs`, `.github/actions/setup-sync-wasm`, root pnpm manifests and lockfile |
   | Distribution | Root `manifest.json`, `versions.json`, `scripts/obsidian-release`, `.github/scripts/*obsidian-release.sh`, `.github/workflows/release-obsidian-plugin.yml` |

3. Decide whether users will see a change in sync, sign-in, remote vaults, recovery, vault safety, installation or compatibility. A Rust-only fix can affect Obsidian without any binding changes. Check target-specific code, feature flags and negotiated capabilities before claiming a feature is available. Skip native-only work in `crates/sync-native`, CLI-only changes, tests, internal refactors and build changes with no plugin-visible effect. For mixed changes, describe only the Obsidian impact.
4. If no note is needed, briefly explain why and continue the requested git or PR task.

## Update the cumulative notes

Read `next.md` and check its PR and pending diffs. If the existing bullets cover all plugin-facing changes, report that coverage and continue without another note commit. Otherwise preserve existing entries and add or refine only missing details. Create the file if absent.

Use concise English bullets that describe what users can do or what went wrong and when. Keep end-to-end encryption guarantees accurate. Never imply that plaintext vault contents or keys are uploaded. Leave commit links, attribution, version and date to the release scripts.

```markdown
# Next Obsidian plugin release

## Added

## Changed

## Fixed
```

Place each `- ` bullet under the appropriate heading. The release workflow removes empty sections, generates `latest.md` and resets `next.md`. Leave those steps to the workflow.

When committing directly to `main`, verify the intended note changes are staged. For PRs, verify the cumulative diff covers the changes before opening or updating the PR.

## Refresh from a previous release

For a full refresh, confirm the latest published Obsidian version from GitHub if uncertain. Fetch any missing tag or history. Exported tags point to snapshots on `release/obsidian`. Read `git show <tag>:release-source.json` and use its `commit` field as the source baseline. For older tags without that file, verify the corresponding mainline release commit from history. Check ancestry with `git merge-base --is-ancestor <commit> HEAD`, then review `git diff <commit> HEAD` across the paths above and account for pending changes.
