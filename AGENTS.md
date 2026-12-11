## Project Overview

Synch is an end-to-end encrypted Obsidian Sync alternative. The repository is a pnpm workspace with:

- `apps/api`: Cloudflare Workers API, Hono, Drizzle, Better Auth.
- `apps/obsidian-plugin`: Obsidian plugin client.
- `apps/cli`: native Rust CLI. Its OS adapters live in `crates/sync-native`.
- `packages/*`: shared workspace packages.

Prioritize preserving end-to-end encryption guarantees, vault safety, and compatibility with Obsidian plugin behavior.

## Engineering Approach

Favor long-term maintainability over quick patches. Do not paper over symptoms with narrow, brittle fixes when the surrounding design needs adjustment.

- Understand the relevant module boundaries, data flow, and existing abstractions before changing code.
- Prefer cohesive fixes that address the underlying cause while preserving the current architecture and user-facing behavior.
- Keep changes scoped, but make the scope large enough to avoid duplicating logic, bypassing invariants, or adding special cases that future work will have to unwind.
- When a short-term workaround is unavoidable, document the reason, the tradeoff, and the follow-up needed to remove it.

- Run sync benchmarks only when a code change is likely to have a meaningful impact on sync performance. Follow [the benchmark README](benchmarks/sync/README.md) to compare results before and after the change.

## Package Manager

Use `pnpm`. Do not use `npm` or `yarn`.

## Common Commands

From the repository root:

```sh
cargo test --locked -p synch-cli -p sync-native
pnpm build:cli

pnpm lint
pnpm lint:obsidian
pnpm lint:all
pnpm typecheck

pnpm -C apps/api test:unit
pnpm -C apps/api test:integration:cloudflare
pnpm -C apps/api test:e2e:node
pnpm -C apps/api typecheck

pnpm -C apps/obsidian-plugin test --run
pnpm -C apps/obsidian-plugin typecheck
pnpm -C apps/obsidian-plugin build

pnpm -C packages/sync-client test --run
pnpm -C packages/sync-runtime test --run
pnpm -C packages/sync-transport test --run
pnpm -C packages/sync-testkit test
pnpm -C packages/vault-crypto test --run
```
