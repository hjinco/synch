# Contributing to Synch

Open a pull request directly for a focused fix. For a new feature or a change
to sync, encryption, authentication, or vault files, consider opening an issue
first to discuss the behavior.

Describe what changed, why, and how you tested it. Use synthetic vault data
in examples and logs. Remove credentials and tokens before sharing them.

## Repository conventions

- Follow [AGENTS.md](https://github.com/hjinco/synch/blob/main/AGENTS.md) for testing and plugin release notes.
- Install the Bun version in `.bun-version` globally. Use pnpm for dependencies and workspace commands.
- See [Sync tests](.agents/skills/sync-tests/SKILL.md) for shared scenarios, fault injection and replay.
- After changing API dependencies, run `pnpm sync:api-lockfile` from the root to update the standalone template.
- Regenerate `apps/api/web/vendor` on Linux x64 or let API CI update it on a writable branch.

## Obsidian checks

Run `pnpm lint:obsidian` for the same ESLint checks used in regular CI.

To run the release scanner on demand from the main checkout, use
`pnpm review:obsidian`. It builds production Wasm and runs the pinned Obsidian
Workflows scanner on a temporary export of the working tree. This requires the
Wasm build tools and network access. The release workflow runs the scanner by
default.

The sync and encryption modules are embedded in `main.js` for offline startup
without decompression. The scanner reports this as one `bundle-inline-wasm`
warning. Local and release checks show that warning and fail on any other
warning, error, or inconclusive check.

## Obsidian release source

From the exported source root, run `pnpm install --frozen-lockfile` and
`pnpm build`. The export includes Wasm and records the release endpoint in
`release-source.json`, so reviewers can reproduce the plugin without Rust.
