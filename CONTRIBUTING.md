# Contributing to Synch

Open a pull request directly for a focused fix. For a new feature or a change
to sync, encryption, authentication, or vault files, consider opening an issue
first to discuss the behavior.

Describe what changed, why, and how you tested it. Use synthetic vault data
in examples and logs. Remove credentials and tokens before sharing them.

## Repository conventions

- Follow [AGENTS.md](https://github.com/hjinco/synch/blob/main/AGENTS.md) for testing and plugin release notes.
- Install the Bun version in `.bun-version` globally. Use pnpm for dependencies and workspace commands.
- See [Testing sync across devices](https://github.com/hjinco/synch/blob/main/simulation/README.md) for shared scenarios, fault injection and replay.
- After changing API dependencies, run `pnpm sync:api-lockfile` from the root to update the standalone template.
- Regenerate `apps/api/web/vendor` on Linux x64 or let API CI update it on a writable branch.

## Obsidian release source

From the exported source root, run `pnpm install --frozen-lockfile` and
`pnpm build`. The export includes Wasm and records the release endpoint in
`release-source.json`, so reviewers can reproduce the plugin without Rust.
