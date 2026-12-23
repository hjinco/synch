# Choose the measurement boundary

Consult the [backend guide](../../../../benchmarks/sync/README.md#what-each-backend-measures) before interpreting I/O.

| Question | Choice | What actually runs |
| --- | --- | --- |
| How does scheduling respond to changing I/O? | Simulation with `--remote memory` | Real Rust runtime and crypto, virtual client disk and network, in-memory remote |
| Does API behavior change the work? | Simulation with `--remote api` | Bun API engine over local pipes and temporary file-backed SQLite, virtual client I/O |
| What happens on the host filesystem and local HTTP stack? | `--backend wasm` or supported `--backend native` workloads | Temporary files and local API, Node/Wasm with in-memory store or native Rust with SQLite |

Even a memory simulation can write reports, traces and build artifacts. Local integration includes host caching. Neither integration client measures Obsidian renderer latency.

## Isolate a resource

Start with a [profile](../../../../simulation/environments/) and inspect the [resolved configuration](../../../../simulation/config/environment.ts). Record overrides, seed, environment fingerprint and runtime limits. Keep the seed fixed to repeat jitter. Keys and nonces remain fresh.

- Change one dimension at a time. For a requested concurrency study, try `pnpm bench:sync -- --workload initial-pull --dataset notes-1k --env mobile --sweep concurrency=2,4,8,16 --output "$PWD/benchmark-results/mobile-pull.json"`. Inspect achieved concurrency. The scheduler can stay below the ceiling.
- Separate link RTT and throughput from server queueing. During a modeled outage, timers and disk work continue. Disk reads and writes share the modeled device.
- `--memory-mib` sets the admission budget. Profile `memory.capacityMiB` and `pressureMiB` affect simulated buffer allocations. Neither measures process RSS.
- Profiles are synthetic. Virtual time excludes CPU execution and OS caching.
