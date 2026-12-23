---
name: sync-tests
description: Use when implementing, fixing or reviewing Synch client or engine sync behavior, changing the shared sync simulator, investigating simulation failures, or writing and running sync tests across Rust, CLI, Wasm and Obsidian. Covers client compatibility with API servers. Excludes server-only API tests.
---

# Synch sync tests

Work from the repository root. Follow [AGENTS.md](../../../AGENTS.md). Run
`pnpm install --frozen-lockfile` and use the pinned Bun and Rust versions.
Sync suites use cargo-nextest and Wasm builds require wasm-bindgen.
See [root scripts](../../../package.json) for build and test commands.
For review-only work, identify missing checks and risks without changing the code.

## Map the change before choosing tests

Identify what a device should observe before, during and after the change.
Search existing assertions by behavior, returned fields, event names and diagnostics
across the engine, bindings, client adapters and test harness. Trace consumers even
when only a Rust file changed. For example, a new meaning of `complete` can affect
one-shot CLI sync, Wasm transfers and plugin retry handling independently.

Choose the narrowest test that reproduces the risk. Read only the relevant guides.
Extend a case for another input or assertion. Give independently failing behaviors
distinct names. Add another layer only for a distinct risk.

| What needs proof | Where to work |
| --- | --- |
| Journal atomicity, locks, authenticated installation, parsing or adapter decisions | Unit tests beside the owning Rust or TypeScript component. Keep internal safety checks when adding a public regression. |
| A specific sequence of edits, conflicts, interruptions or restarts across devices | [Engine regressions](references/regression.md) |
| Unknown orderings, failing seeds, profile correctness, explorer replay or simulator behavior | [Simulation](references/simulation.md) |
| A portable guarantee across clients or API targets | [Contracts](references/contracts.md) |
| Bindings, persistent storage, plugin lifecycle, mixed clients, transfers or upgrades | [Integration](references/integration.md) |
| Actual app events, filesystem watchers or process termination | [End to end](references/e2e.md) |

For sync performance measurements, comparisons and benchmark fault recordings, use [sync-benchmarks](../sync-benchmarks/SKILL.md).

For focused Rust unit tests use `cargo nextest run --locked -p <package> <filter>`.
For TypeScript use the owning package's pnpm test script so its preload hooks run,
for example `pnpm -C packages/sync-runtime test -t "mtime"`.
Server-only auth, permissions, storage and API behavior belong under
[apps/api/test](../../../apps/api/test/) with the API's own test commands.

## Verify the change

- For a bug, reproduce the original symptom before the fix when feasible. Check that
  the filter selected the intended test and the fault reached the intended boundary.
  Use synthetic vaults and disposable credentials. Keep user data out of traces.
- Observe the affected devices before any recovery action. Compare against independent
  expected paths, bytes and identities. Agreement among peers can hide shared data loss.
- When an expectation fails, check the intended behavior, the observed state and the
  fixture separately. For an intentional change, assert the replacement guarantee
  and preserve unaffected protocol behavior. Never silence failures by weakening
  assertions, skipping a host or adding an unsolicited recovery sync.
- Rerun the reproduction and the affected suites, including existing checks in other
  layers. Check skips, filters and any suites left unrun by an early failure.
  Follow repository validation rules. When committing, include affected tests with
  the behavior change. Report the evidence, failures and unverified paths.
