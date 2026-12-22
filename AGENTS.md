# Synch

- Preserve end-to-end encryption, vault safety, and Obsidian plugin compatibility.
- Use `pnpm` exclusively for JavaScript and TypeScript.
- Always use `pnpm typecheck` for local type checks.
- Run Storybook checks in `apps/api` with `pnpm -C apps/api typecheck:storybook` and `pnpm -C apps/api build:storybook`.
- Run workspace testkit and benchmark checks with `pnpm --filter @synch/sync-testkit --filter @synch/sync-benchmarks run typecheck` and `pnpm --filter @synch/sync-testkit --filter @synch/sync-benchmarks run test`.
- Check Rust formatting with `pnpm fmt:rust:check` and run Rust lints with `pnpm lint:rust`.
- Run `pnpm lint`, `pnpm lint:obsidian`, `pnpm format:check` and `pnpm check:api-lockfile` before submitting changes. Format with `pnpm format` and verify the committed vault crypto bundle with `pnpm -C apps/api check:vault-crypto`.
- Run the full Rust suite with `pnpm test:rust` (includes doctests). For targeted tests, use `cargo nextest run --locked -p <package> [filter]`. Reserve `cargo test` for doctests (`cargo test --doc --locked`).
- After each implementation, refactor the affected code for clarity and thoroughly test the changes, including edge cases and regressions.
- Skip [sync benchmarks](benchmarks/sync/README.md) for routine refactoring, including cleanup during feature work. For general development, run them once at task end only if you can identify a concrete change to sync workload or scheduling likely to affect performance, such as extra requests, file reads, or reduced concurrency. Skip when uncertain.
- Follow Conventional Commits for commit messages (e.g., `feat(api): add sync endpoint`).
- When fixing bugs found through simulation, write regression tests that reproduce user actions and verify observable outcomes without relying on random seeds or implementation details.

## Obsidian release notes

- Update `apps/obsidian-plugin/release-notes/next.md` for user-visible plugin changes, including those in Rust/Wasm and shared TypeScript packages. Skip CLI-only changes, internal refactors, and tests.
- Include the notes in each relevant direct commit to `main`. For PRs, cover the full diff and avoid duplicate entries.
