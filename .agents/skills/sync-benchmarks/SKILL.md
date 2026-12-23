---
name: sync-benchmarks
description: Use for Synch sync performance investigations, benchmark design and maintenance, simulation resource profiles, trace analysis, fault recovery costs and revision comparisons. Route correctness regressions and explorer seeds to sync-tests.
---

# Synch sync benchmarks

Work from the repository root. Follow [AGENTS.md](../../../AGENTS.md) for when to run benchmarks. For routine refactors, use focused tests. In general development, run once at the end only for a concrete expected change to sync work or scheduling. Skip when uncertain. For a requested performance study, match the requested scope. Use existing reports for analysis when they answer the question.

Start with the user-visible operation, the proposed mechanism and one primary metric. Identify the correctness check that would catch skipped work. For example, a faster move must preserve identities and avoid re-uploading bodies.

| Task | Read |
| --- | --- |
| Choose or extend a workload and verify it | [Scenarios](references/scenarios.md) |
| Choose a backend, remote, profile or sweep | [Environments](references/environments.md) |
| Diagnose time, resource usage, traces or recovery | [Measurement](references/measurement.md) |
| Compare revisions or assess a regression | [Comparison](references/comparison.md) |

Use the [benchmark guide](../../../benchmarks/sync/README.md) for supported flags, prerequisites and combinations. Use the [shared simulator map](../../../simulation/README.md) for ownership and explorer commands. For engine invariants, race reproduction or a permanent regression, use [sync-tests](../sync-tests/SKILL.md).

Before running, install dependencies with `pnpm install --frozen-lockfile` if needed. For integration, run `pnpm build:wasm` if bindings are missing or Rust changed. Use synthetic data, fresh output paths and disposable accounts. Keep real vaults, credentials and sensitive traces out of reports.

Report the workload, resolved settings, revisions, sample counts, primary metric with units, supporting work counters, verification outcome and artifact paths. Separate observed results from possible causes. Flag missing measurements, failed samples and limits on conclusions.
