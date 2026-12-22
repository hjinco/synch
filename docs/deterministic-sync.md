# A deterministic sync engine

**Design proposal** · A guide for incremental refactoring of the Obsidian
and CLI clients.

A user edits a note while a download is in progress. Sync reports success,
but the edit is gone. Can we find the first decision that put the edit at
risk, even if nobody thought to log that decision?

The goal is to revisit a sync decision after an incident, inspect it with
new questions, and turn a confirmed failure into a regression test.

## What determinism means

For a given engine version, the same starting state and the same ordered
inputs should lead to the same decisions, state transitions, and requested
actions. The engine decides what to do. The environment performs the work
and reports what happened.

Concurrent work can stay concurrent. What matters is the order in which
the engine observes results that affect a decision. In the example above,
the download might start before the edit and finish after it. Knowing
which request started first tells us little about whether the engine saw
the edit before replacing the file.

Determinism makes a mistake repeatable. We still need an independent way
to recognize it.

## Investigating a failure

Production, replay, and simulation should exercise the same sync decisions.
Each answers a different question.

- **What did the client observe?** A flight recorder keeps a bounded local
  history of inputs and outcomes. An investigator should be able to follow
  a change across retries and understand why work was deferred, skipped,
  or considered complete.
- **When did the result become unsafe?** Invariant checks identify the
  earliest observed violation of a safety rule, even when sync reports
  success. For example, a successful download alone cannot justify
  discarding an unsent edit. The violation gives us a place to start
  looking for the earlier decision that caused it.
- **Can we reproduce the decision?** Replay runs the original engine in
  isolation. With sufficient inputs, we can add diagnostics after the
  incident and inspect decisions the original logs omitted. If execution
  diverges, identify the first mismatch and mark subsequent conclusions
  as uncertain.
- **What else could trigger the failure?** Simulation varies the timing
  and order of events. Once the failure is understood, capture the user
  actions and observable outcome in a regression test that survives
  changes to the scheduler.

Synch already supports [replay of simulated runs](../simulation/README.md#explore-schedules-and-replay-failures).
Reconstructing an incident from a live client remains a design goal.

## Limits and safeguards

Exact replay requires the relevant starting state and every input that
influenced the decision. A partial history may support a plausible
reproduction. Label it as such. If the client never observed an edit,
its history alone cannot tell us whether Obsidian emitted the event.

Preserve end-to-end encryption. Keep diagnostic history on the device,
outside synced files, and require explicit consent to share it. Exclude
vault contents, raw paths, credentials, and cryptographic secrets from
recordings. Accept that some content-dependent failures will remain
unreproducible. Never weaken production randomness to make replay easier.

Recording failures must leave sync and recovery safe. Replay must never
write to a live vault or contact a production server.

## Questions for each refactor

Apply these questions to one sync decision at a time.

- What state and observations explain the decision? Could hidden timing
  or host behavior change it?
- Could we investigate the same decision later without asking the user
  to trigger the bug again? What evidence would still be missing?
- Which user-visible guarantee must hold if the order of events changes,
  a request fails, or the client restarts?
- Can we verify that guarantee with synthetic data while preserving
  existing Obsidian and CLI behavior?
