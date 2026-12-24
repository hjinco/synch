# Sync execution architecture

Synch aims to minimize the time it takes for devices to agree on verified
content while keeping the vault responsive to local edits. The engine
overlaps disk, CPU and network work within a bounded memory budget.
A large attachment should make progress even when it is the only file
left. Saving a note should remain fast while that attachment is moving.

## Four decisions

| Crate | Question | Responsibility |
| --- | --- | --- |
| `sync-core` | What is safe to do? | Decide which effects may proceed given entry state, path ownership and recovery obligations. |
| `sync-runtime` | What work is ready? | Turn authorized effects into dependent stages, execute them through the host and interpret results. |
| `sync-scheduler` | What should run next? | Choose among ready stages across operations and sessions, balancing latency, throughput and fairness. |
| `sync-resources` | What can fit safely? | Enforce shared limits on memory and concurrent use of disk, CPU and transport. |

The distinction matters when several operations compete for the same
device. A download may have enough memory to run while a local edit makes
installation unsafe. A safe upload may have to wait for memory. When two
safe uploads fit individually but only one can start, scheduling policy
decides which goes first.

## Current and proposed execution flows

Both diagrams follow a foreground save while an attachment is uploading.
Each shows one successful dispatch. Other work can run concurrently.

### Current flow

The runtime and core select work within a transfer window. Each active
job requests capacity as it reaches a stage. The resource queue also
applies priority when several jobs want the same capacity.

```mermaid
sequenceDiagram
    participant C as sync-core
    participant R as sync-runtime
    participant B as sync-resources
    participant H as Host
    H->>R: Note saved during upload
    R->>B: Read preparation capacity
    B-->>R: Available window
    R->>C: Offer pending work and capacity
    C-->>R: Decide window slot and admission
    R->>R: Start admitted note job
    R->>B: Request bytes and read slot
    B->>B: Prioritize waiting requests
    B-->>R: Grant capacity
    R->>H: Read note
    H-->>R: Return bytes
    R->>B: Release read slot and request CPU
    Note over R,H: Job continues through its remaining stages
    R->>C: Report job outcome
```

### Proposed flow

The core determines which operations may proceed. The runtime exposes
their ready stages to one scheduler. The scheduler can compare the note
read with speculative attachment work before either acquires capacity.

```mermaid
sequenceDiagram
    participant C as sync-core
    participant R as sync-runtime
    participant S as sync-scheduler
    participant B as sync-resources
    participant H as Host
    H->>R: Note saved during upload
    R->>C: Report edit
    C-->>R: Authorize independent operations
    R->>S: Offer note read and next attachment read
    B-->>S: Available capacity
    S-->>R: Select note read first
    R->>B: Reserve bytes and read slot
    B-->>R: Grant capacity
    R->>H: Read note
    H-->>R: Return bytes
    R->>B: Release read slot and retain byte charge
    R->>S: Offer note hash alongside pending work
    Note over R,H: Each completion exposes newly ready stages
    R->>C: Report operation outcome
```

The note may win in both designs. The difference is where that choice
is made. A shared scheduler can select the note hash and the attachment
read together when CPU, disk and memory are available.

## Separating scheduling policy from sync-core

The current `sync-core::scheduler` combines rules for safe execution with
work selection and resource limits. The proposed architecture gives each
decision one owner.

- **`sync-core` retains correctness rules.** It determines which operations
  may coexist and which must wait. These rules cover entry dependencies,
  path conflicts, journal and recovery obligations, and any ordering between
  push and pull required to protect local edits or preserve sync state.
- **`sync-scheduler` takes over execution policy.** Among eligible operations,
  it chooses which to advance first, how long deferred work can wait, how
  to prioritize foreground saves and how much work to prepare ahead.
- **`sync-resources` takes over capacity accounting.** It enforces hard
  limits on workers, CPU, disk, transfers and memory. The scheduler can
  choose to use less capacity as conditions change.

The dividing line is whether changing the order could violate a sync
invariant. If publishing a download before resolving a local edit could
overwrite that edit, the core must forbid that order. If two independent
transfers can safely run in either order, the scheduler can choose the
one that reduces user-visible latency.

## Work flows through dependencies

The runtime sees an authorized operation as a graph of dependent stages.
Completing a stage makes its successors eligible once their other inputs
are available. The scheduler needs to see only the ready work. The runtime
can retain the rest as compact operation state, even for a large vault.

```text
Push    Read → Hash → Encrypt → Upload → Acknowledge
Pull    Download → Decrypt and verify → Stage → Publish
```

These are logical dependencies. A host can hash while reading or verify
while decrypting. The runtime can combine stages when sharing a buffer
saves work and separate them when doing so releases a scarce resource.

Independent files can occupy different stages at the same time. A large
file exposes the same opportunity across blocks. While one encrypted
block uploads, the next can be read and sealed. While a downloaded block
is verified and written to private staging, the next can be fetched.
Small notes can share a request to reduce per-file overhead.

Execution can finish out of order wherever the protocol allows. The
runtime preserves the order required for file assembly, publication and
cursor advancement. Only verified, complete content may become visible
in the vault.

## Capacity follows the data

A buffer consumes memory for as long as any operation needs it, including
time spent waiting for transport or resolving a retry. A CPU worker is
needed only while computation runs. Tracking these lifetimes separately
lets other work use the CPU while prepared data waits for the network.

This creates backpressure. When uploads slow down, queued ciphertext
occupies more of the memory budget and limits further reads. The scheduler
favors work that can finish and release memory. Speculative preparation
must always leave enough capacity for work already in progress to finish.

The scheduler can adjust how far ahead to prepare work as conditions
change. A fast network may benefit from more readers or crypto workers.
A saturated connection may benefit from fewer prepared blocks. The goal
is to keep the bottleneck supplied while leaving room for foreground edits
and ensuring background transfers continue to advance.

## Safety across hosts

Native and Obsidian clients share the same sync decisions and scheduling
model. Each host exposes its actual execution capabilities and costs,
including worker availability, buffer copies and main-thread constraints.

The runtime owns the boundary between speculative work and durable
progress. It preserves end-to-end encryption, checks that results still
belong to the current operation and follows the core's recovery decisions
when an external outcome is uncertain. A prefetched block can be discarded
on restart. A commit whose reply was lost must be reconciled before retrying.
