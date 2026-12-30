# Synch

- Preserve end-to-end encryption, vault safety, and Obsidian plugin compatibility.
- Use `pnpm` exclusively for JavaScript and TypeScript.
- Always use `pnpm typecheck` for local type checks.
- Run Storybook checks in `apps/api` with `pnpm -C apps/api typecheck:storybook` and `pnpm -C apps/api build:storybook`.
- Check Rust formatting with `pnpm fmt:rust:check` and run Rust lints with `pnpm lint:rust`.
- Run the full Rust suite with `pnpm test:rust`. For targeted tests, use `cargo nextest run --locked -p <package> [filter]`.
- After each implementation, refactor the affected code for clarity and thoroughly test the changes, including edge cases and regressions.
- Skip [sync benchmarks](benchmarks/sync/README.md) for routine refactoring, including cleanup during feature work. For general development, run them once at task end only if you can identify a concrete change to sync workload or scheduling likely to affect performance, such as extra requests, file reads, or reduced concurrency. Skip when uncertain.
- Follow Conventional Commits for commit messages (e.g., `feat(api): add sync endpoint`).

## Obsidian release notes

- Update `apps/obsidian-plugin/release-notes/next.md` for user-visible plugin changes, including those in Rust/Wasm and shared TypeScript packages. Skip CLI-only changes, internal refactors, and tests.
- Include the notes in each relevant direct commit to `main`. For PRs, cover the full diff and avoid duplicate entries.
