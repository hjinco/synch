//! In-memory effect host. Only the planner decides what work to do. Read
//! outcomes come from the working copy, writes go through Namespace::apply.
use super::cases::{self, Case, Random};
use std::collections::BTreeMap;
use sync_core::{
    Action, Binding, EntryId, File, Local, Mutation, Outcome, PathId,
    namespace::{Blocked, Capture, Namespace, Side},
    planner::Planner,
    scheduler::{Command, Limits, Quote, Scheduler, Wait},
};

pub fn limits(workers: u32) -> Limits {
    Limits {
        workers,
        transfers: 1 + workers / 2,
        cpu: workers,
        bytes: 24,
    }
}

pub fn issue(p: &mut Planner, now: u64, limits: Limits) -> Vec<Command> {
    let mut rerouted = std::collections::BTreeSet::new();
    loop {
        let mut copies = BTreeMap::new();
        let mut quotes = BTreeMap::new();
        for e in p.scheduler.ready() {
            let id = e.token.entry;
            quotes.insert(
                e.token,
                Quote {
                    bytes: 1 + (id.0 % 4) as u64,
                    priority: (id.0 % 3) as u8,
                    ..Quote::default()
                },
            );
            if let Action::Install(i) = e.action
                && let Some(copy) = i.preservation()
            {
                let id = cases::copy_id(id);
                copies.insert(
                    e.token,
                    Capture::Create(Binding {
                        id,
                        file: File {
                            path: PathId(id.0),
                            ..copy.source
                        },
                    }),
                );
            }
        }
        let batch = p.plan(now, limits, &quotes, &copies).unwrap();
        let waiting = batch.waiting.clone();
        let work = batch.persisted();
        if p.scheduler.running().next().is_some() || p.scheduler.settled() {
            check_batch(&work, limits);
            return work;
        }
        // A blocked unsent owner can still be moved. Requote every effect
        // after each successful redirect, including dependent waiters.
        assert!(
            waiting.iter().any(|(&token, &wait)| {
                let Wait::Path(Blocked::Occupied(other)) = wait else {
                    return false;
                };
                if p.reroute(token, wait, cases::spare(other)).unwrap() {
                    assert!(
                        rerouted.insert((token.entry, other)),
                        "reroute loop at tick {now}"
                    );
                    true
                } else {
                    false
                }
            }),
            "stalled at tick {now}: {waiting:?}"
        );
    }
}

pub fn check_batch(work: &[Command], limits: Limits) {
    assert!(work.len() <= limits.workers as usize);
    assert!(work.iter().map(|c| c.cost.bytes).sum::<u64>() <= limits.bytes);
    assert!(work.iter().map(|c| c.cost.cpu).sum::<u32>() <= limits.cpu);
    assert!(work.iter().map(|c| c.cost.transfers).sum::<u32>() <= limits.transfers);
    for (n, c) in work.iter().enumerate() {
        for other in &work[..n] {
            assert!(!c.resources.conflicts(&other.resources));
        }
    }
}

fn rekey(local: &Namespace, old: EntryId, fresh: EntryId) -> Namespace {
    Namespace::new(
        Side::Local,
        local.bindings().map(|b| {
            if b.id == old {
                Binding { id: fresh, ..b }
            } else {
                b
            }
        }),
    )
    .unwrap()
}

pub fn complete(p: &mut Planner, case: &Case, command: &Command) {
    let mut results = BTreeMap::new();
    for &effect in &command.effects {
        let token = effect.token;
        let id = token.entry;
        let read = || p.local.file(id);
        let outcome = match effect.action {
            Action::Hash | Action::Verify(_) => read().map_or(Outcome::Missing, Outcome::Hashed),
            Action::Recreate(file) => {
                assert_eq!(read(), Some(file));
                Outcome::Allocated(cases::recreated(id))
            }
            Action::Seal(edit) => {
                assert_eq!(edit.content, read());
                Outcome::Sealed(Mutation((id.0 << 64) | u128::from(token.sequence)))
            }
            Action::Upload(_) => Outcome::Uploaded,
            Action::Commit(proposal) => {
                assert_eq!(proposal.edit.content, read());
                Outcome::Accepted(proposal.mutation)
            }
            Action::Download(pull) | Action::Merge { pull, .. } => {
                let remote = p.remote.file(id).unwrap();
                assert_eq!(pull.target.content, Some(remote));
                assert_eq!(pull.expected, read());
                if matches!(effect.action, Action::Download(_)) {
                    Outcome::Downloaded(remote.digest)
                } else if case.mergeable.contains(&id) {
                    Outcome::Merged(cases::merged(id))
                } else {
                    Outcome::Conflict(remote.digest)
                }
            }
            Action::Install(i) => Outcome::Installed(i.journal),
            other => panic!("unexpected recovery {other:?}"),
        };
        assert!(results.insert(token, outcome).is_none());
    }
    apply(p, command);
    acknowledge(p, command, results);
}

fn apply(p: &mut Planner, command: &Command) {
    if let Some(group) = &command.group {
        match group.side() {
            Side::Local => p.local.apply(group).unwrap(),
            Side::Remote => p.remote.apply(group).unwrap(),
        }
    }
}

fn acknowledge(p: &mut Planner, command: &Command, results: BTreeMap<sync_core::Token, Outcome>) {
    let created = p.scheduler.complete(command.id(), &results).unwrap();
    for b in created {
        if matches!(command.effects[0].action, Action::Recreate(_)) {
            p.local = rekey(&p.local, command.id().entry, b.id);
        }
        assert_eq!(p.local.file(b.id), Some(b.file));
    }
    p.scheduler.check().unwrap();
}

pub fn check_final(p: &Planner, case: &Case) {
    assert!(p.scheduler.settled());
    let snapshot = p.scheduler.snapshot();
    assert!(snapshot.journals.is_empty());
    assert!(snapshot.unissued.is_empty());
    assert_eq!(snapshot.entries.len(), case.expected.len());
    for (&id, &want) in &case.expected {
        let cp = snapshot.entries[&id];
        assert_eq!(cp.base, want, "base of {id:?}");
        assert_eq!(cp.remote, want, "remote head of {id:?}");
        assert_eq!(cp.local, Local::Verified(want.content));
        assert_eq!(cp.changed_root, None);
        assert_eq!(p.local.file(id), want.content);
        assert_eq!(p.remote.file(id), want.content);
    }
    let expected: Vec<_> = case
        .expected
        .iter()
        .filter_map(|(&id, h)| h.content.map(|file| Binding { id, file }))
        .collect();
    assert_eq!(p.local.bindings().collect::<Vec<_>>(), expected);
    assert_eq!(p.remote.bindings().collect::<Vec<_>>(), expected);
    for b in expected {
        assert_eq!(p.local.owner(b.file.path), Some(b.id));
        assert_eq!(p.remote.owner(b.file.path), Some(b.id));
    }
}

// Drop all in-flight callbacks in one round. A worker could have stopped
// on either side of its atomic write. Only a journaled effect may resume.
#[derive(Clone, Default)]
pub(super) struct Receipts(BTreeMap<EntryId, (Action, bool)>);

impl Receipts {
    pub(super) fn crash(
        &mut self,
        p: &mut Planner,
        work: &[Command],
        committed: impl Fn(&Command) -> bool,
    ) {
        let durable = p.scheduler.snapshot();
        for c in work.iter().filter(|c| c.group.is_some()) {
            let applied = committed(c);
            if applied {
                apply(p, c);
            }
            for e in &c.effects {
                assert!(self.0.insert(e.token.entry, (e.action, applied)).is_none());
            }
        }
        p.scheduler = Scheduler::restore(durable).unwrap();
        p.scheduler.check().unwrap();
    }

    pub(super) fn recover(&mut self, p: &mut Planner, command: &Command) {
        let results = command
            .effects
            .iter()
            .map(|e| {
                let (original, applied) = self.0.remove(&e.token.entry).unwrap();
                let outcome = match (original, e.action) {
                    (Action::Install(i), Action::RecoverInstall(retry)) if retry == i => {
                        if applied {
                            Outcome::Installed(i.journal)
                        } else {
                            Outcome::NotApplied
                        }
                    }
                    (Action::Commit(proposal), Action::Resolve(retry)) if retry == proposal => {
                        if applied {
                            Outcome::Accepted(proposal.mutation)
                        } else {
                            Outcome::Rejected {
                                mutation: proposal.mutation,
                                head: proposal.edit.base,
                                same_root: true,
                            }
                        }
                    }
                    _ => panic!("did not recover the original write"),
                };
                (e.token, outcome)
            })
            .collect();
        acknowledge(p, command, results);
    }
}

/// If requested, stop before/after the first batch that writes to this side.
pub fn settle(case: &Case, rng: &mut Random, interrupt: Option<(Side, bool)>) -> bool {
    let mut p = Planner::new(case.rows.iter().copied()).unwrap();
    let limit = limits(1 + rng.pick(6) as u32);
    let mut receipts = Receipts::default();
    let mut crashed = false;
    for tick in 1..=32 * case.expected.len() as u64 + 8 {
        let mut work = issue(&mut p, tick, limit);
        if work.is_empty() {
            assert!(receipts.0.is_empty());
            check_final(&p, case);
            return crashed;
        }
        rng.shuffle(&mut work);
        if !crashed
            && let Some((side, applied)) = interrupt
            && work
                .iter()
                .any(|c| c.group.as_ref().is_some_and(|g| g.side() == side))
        {
            receipts.crash(&mut p, &work, |_| applied);
            crashed = true;
            continue;
        }
        for command in work {
            if matches!(
                command.effects[0].action,
                Action::RecoverInstall(_) | Action::Resolve(_)
            ) {
                receipts.recover(&mut p, &command);
            } else {
                complete(&mut p, case, &command);
            }
        }
    }
    panic!("did not reach a fixed point");
}
