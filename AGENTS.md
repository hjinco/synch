# Synch

- Preserve end-to-end encryption, vault safety, and Obsidian plugin compatibility.
- Use `pnpm` exclusively for JavaScript and TypeScript.
- Always use `pnpm typecheck` for local type checks.
- Run Storybook checks in `apps/api` with `pnpm -C apps/api typecheck:storybook` and `pnpm -C apps/api build:storybook`.
- Run workspace testkit and benchmark checks with `pnpm --filter @synch/sync-testkit --filter @synch/sync-benchmarks run typecheck` and `pnpm --filter @synch/sync-testkit --filter @synch/sync-benchmarks run test`.
- Run the full Rust suite with `pnpm test:rust` (includes doctests). For targeted tests, use `cargo nextest run --locked -p <package> [filter]`. Reserve `cargo test` for doctests (`cargo test --doc --locked`).
- After each implementation, refactor the affected code for clarity and thoroughly test the changes, including edge cases and regressions.
- Run sync benchmarks once at the end of a task only when changes are likely to affect sync performance through changes to algorithms, network requests, disk I/O, or concurrency. Skip when uncertain.
- Follow Conventional Commits for commit messages (e.g., `feat(api): add sync endpoint`).

## Obsidian release notes

- Update `apps/obsidian-plugin/release-notes/next.md` for user-visible plugin changes, including those in Rust/Wasm and shared TypeScript packages. Skip CLI-only changes, internal refactors, and tests.
- Include the notes in each relevant direct commit to `main`. For PRs, cover the full diff and avoid duplicate entries.
