# Compare revisions

Use the [comparison driver](../../../../benchmarks/sync/README.md#compare-two-revisions) for product changes. It pins the benchmark definition, simulation host and worker across detached worktrees. Each revision supplies its runtime and, for the API remote, its API engine. A change confined to the pinned simulator needs separate model validation. An incompatible revision that fails to build yields no performance estimate.

For an optimization study, estimate noise with A/A and change with A/B. Adapt the workload and refs to the request. These example iterations are a starting point. Check that the output paths are unused.

```sh
pnpm bench:sync:compare -- --workload single-push --base HEAD --candidate HEAD --warmup 1 --iterations 5 --output "$PWD/benchmark-results/aa.json"
pnpm bench:sync:compare -- --workload single-push --base HEAD --candidate working-tree --warmup 1 --iterations 5 --output "$PWD/benchmark-results/ab.json"
```

- Confirm the intended commits and inspect the dirty state. `working-tree` includes untracked source files. Report unrelated changes that could affect attribution.
- Match fixture, environment fingerprint, seed, remote, backend, policy, trace settings and benchmark definition. Keep the same host conditions. Compare each workload and clock separately.
- The driver alternates order. Use the median of paired duration changes, `100 × (candidate / base − 1)`. Negative means faster. Report absolute durations too. Omit percentages for incomplete pairs and zero baselines.
- Check faster, tied and slower counts against the A/A median absolute gap. A result within noise is inconclusive. Show work counter changes independently. Investigate missing work, failed verification or a worse foreground tail before recommending a change.
