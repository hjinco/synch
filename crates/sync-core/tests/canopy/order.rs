//! Completion is the only variable here. Never split a rotation or reorder
//! the members of a journaled operation as if they were independent workers.
use super::{
    cases::{Case, Random},
    seeds, world,
};
use std::collections::BTreeMap;
use sync_core::{
    Action, Outcome,
    namespace::Capture,
    planner::Planner,
    scheduler::{Command, Limits},
};

fn independent(p: &Planner, jobs: &[Command], limit: Limits) {
    world::check_batch(jobs, limit);
    assert_eq!(jobs.len(), p.scheduler.running().count());
    for (n, c) in jobs.iter().enumerate() {
        assert!(p.scheduler.running().any(|running| running == c));
        let locks = &c.resources;
        for other in &jobs[..n] {
            let prior = &other.resources;
            assert!(locks.entries.is_disjoint(&prior.entries));
            assert!(locks.writes.is_disjoint(&prior.writes));
            assert!(locks.writes.is_disjoint(&prior.reads));
            assert!(locks.reads.is_disjoint(&prior.writes));
        }
        for e in &c.effects {
            let id = e.token.entry;
            assert!(locks.entries.contains(&id));
            if c.group.is_none() {
                for f in [p.local.file(id), p.remote.file(id)].into_iter().flatten() {
                    assert!(locks.reads.contains(&f.path));
                }
            }
        }
        if let Some(group) = &c.group {
            assert_eq!(group.members().len(), c.effects.len());
            for change in group.members() {
                assert!(c.effects.contains(&change.effect));
                for f in [change.source, change.target].into_iter().flatten() {
                    assert!(locks.writes.contains(&f.path));
                }
                if let Some(Capture::Create(b)) = change.capture {
                    assert!(locks.entries.contains(&b.id));
                    assert!(locks.writes.contains(&b.file.path));
                }
                if let Action::Install(i) = change.effect.action
                    && let Some(kept) = i.retained
                {
                    assert!(locks.entries.contains(&kept.id));
                    assert!(locks.reads.contains(&kept.file.path));
                }
            }
        }
    }
}

fn permutations(indices: &mut [usize], n: usize, visit: &mut impl FnMut(&[usize])) {
    if n == indices.len() {
        visit(indices);
        return;
    }
    for k in n..indices.len() {
        indices.swap(n, k);
        permutations(indices, n + 1, visit);
        indices.swap(n, k);
    }
}

// Compare the entire planner including scheduler ages, attempts, journal
// ownership and both indexes, before any subsequent admission can hide drift.
fn every_order(
    before: &Planner,
    jobs: &[Command],
    finish: impl FnMut(&mut Planner, &Command) + Clone,
) -> Planner {
    assert!((2..=4).contains(&jobs.len()));
    let mut expected = None;
    let mut seen = std::collections::BTreeSet::new();
    let mut order: Vec<_> = (0..jobs.len()).collect();
    permutations(&mut order, 0, &mut |indices| {
        assert!(seen.insert(indices.to_vec()));
        let mut p = before.clone();
        let mut finish = finish.clone();
        for &index in indices {
            finish(&mut p, &jobs[index]);
        }
        assert_eq!(p.scheduler.running().count(), 0);
        if let Some(first) = &expected {
            assert_eq!(&p, first, "completion order {indices:?}");
        } else {
            expected = Some(p);
        }
    });
    assert_eq!(seen.len(), (1..=jobs.len()).product::<usize>());
    expected.unwrap()
}

#[test]
fn all_independent_permutations_have_the_same_next_state() {
    let mut widths = [false; 5];
    let mut rotation = false;
    let mut copy = false;
    let mut mixed = false;
    let limit = world::limits(4);
    for seed in seeds(64) {
        eprintln!("permutation seed {seed}");
        let case = Case::generate(seed);
        let mut p = Planner::new(case.rows.iter().copied()).unwrap();
        for tick in 1..=20 * case.expected.len() as u64 + 4 {
            let jobs = world::issue(&mut p, tick, limit);
            independent(&p, &jobs, limit);
            widths[jobs.len()] = true;
            match jobs.as_slice() {
                [] => break,
                [job] => world::complete(&mut p, &case, job),
                _ => {
                    rotation |= jobs.iter().any(|c| c.effects.len() > 1);
                    let effects = || jobs.iter().flat_map(|c| &c.effects);
                    copy |= effects().any(
                        |e| matches!(e.action, Action::Install(i) if i.preservation().is_some()),
                    );
                    mixed |= effects().any(|e| matches!(e.action, Action::Install(_)))
                        && effects().any(|e| matches!(e.action, Action::Commit(_)));
                    p = every_order(&p, &jobs, |p, c| world::complete(p, &case, c));
                }
            }
        }
        world::check_final(&p, &case);
    }
    assert!(widths.into_iter().all(|tested| tested));
    assert!(
        rotation && copy && mixed,
        "missing coverage: rotation={rotation}, copy={copy}, mixed={mixed}"
    );
}

// Keep workers live across admissions. One late completion is deliberately
// repeated after a new grant, possibly for a newer attempt on the same ID.
fn refill(case: &Case, limit: Limits, mut select: impl FnMut(usize) -> usize) -> Planner {
    let mut p = Planner::new(case.rows.iter().copied()).unwrap();
    let mut pending = Vec::new();
    let mut late = None;
    for tick in 1..=20 * case.expected.len() as u64 + 4 {
        pending.extend(world::issue(&mut p, tick, limit));
        independent(&p, &pending, limit);
        if let Some(token) = late {
            let before = p.clone();
            let duplicate = BTreeMap::from([(token, Outcome::Failed)]);
            assert!(p.scheduler.complete(token, &duplicate).unwrap().is_empty());
            assert_eq!(p, before);
        }
        if pending.is_empty() {
            world::check_final(&p, case);
            return p;
        }
        let command = pending.remove(select(pending.len()));
        late = Some(command.id());
        world::complete(&mut p, case, &command);
    }
    panic!("no fixed point while refilling workers");
}

#[test]
fn refilling_slots_after_each_completion_preserves_the_same_tree() {
    let limit = world::limits(6);
    for seed in seeds(96) {
        eprintln!("refill seed {seed}");
        let case = Case::generate(seed);
        let mut rng = Random::new(seed ^ 0xf711);
        let first = refill(&case, limit, |_| 0);
        for other in [
            refill(&case, limit, |n| n - 1),
            refill(&case, limit, |n| rng.pick(n)),
        ] {
            assert_eq!(first.local, other.local);
            assert_eq!(first.remote, other.remote);
            assert_eq!(
                first.scheduler.snapshot().entries,
                other.scheduler.snapshot().entries
            );
        }
    }
}

fn drafts() -> Case {
    use sync_core::{Digest, EntryId, File, Head, Observation, PathId, Policy};
    let mut case = Case::default();
    for n in 1..=3 {
        let id = EntryId(n);
        let local = Some(File {
            path: PathId(n),
            digest: Digest([n as u8; 32]),
        });
        case.rows.push((
            id,
            Observation {
                base: Head::NEW,
                local,
                remote: Head::NEW,
                same_root: true,
                policy: Policy::default(),
            },
        ));
        case.expected.insert(
            id,
            Head {
                revision: 1,
                content: local,
            },
        );
    }
    case
}

#[test]
fn a_new_save_a_failed_worker_and_a_success_can_complete_in_any_order() {
    use sync_core::{
        Digest, EntryId, Event, File, Mutation,
        namespace::{Namespace, Side},
    };
    let edited = EntryId(1);
    let failed = EntryId(2);
    let limit = Limits {
        transfers: 3,
        ..world::limits(3)
    };
    // Stop the three independent publications at each of Hash, Seal, Upload,
    // Verify and Commit. A commit that already reached the server counts.
    for stage in 0..=4 {
        let mut case = drafts();
        let mut p = Planner::new(case.rows.iter().copied()).unwrap();
        for (id, _) in &case.rows {
            p.scheduler.observe(*id, Event::LocalChanged).unwrap();
        }
        for tick in 0..stage {
            for job in world::issue(&mut p, tick, limit) {
                world::complete(&mut p, &case, &job);
            }
        }
        let jobs = world::issue(&mut p, stage, limit);
        assert_eq!(jobs.len(), 3);
        independent(&p, &jobs, limit);
        let old = p.local.file(edited).unwrap();
        let changed = File {
            digest: Digest([9; 32]),
            ..old
        };
        p.local = Namespace::new(
            Side::Local,
            p.local.bindings().map(|mut b| {
                if b.id == edited {
                    b.file = changed;
                }
                b
            }),
        )
        .unwrap();
        p.scheduler.observe(edited, Event::LocalChanged).unwrap();
        let want = case.expected.get_mut(&edited).unwrap();
        want.content = Some(changed);
        if stage == 4 {
            want.revision += 1;
        }

        let mut p = every_order(&p, &jobs, |p, job| {
            let token = job.id();
            let result = match token.entry {
                id if id == failed => Outcome::Failed,
                id if id == edited => match (stage, job.effects[0].action) {
                    (0, Action::Hash) | (3, Action::Verify(_)) => Outcome::Hashed(old),
                    (1, Action::Seal(_)) => Outcome::Sealed(Mutation(777)),
                    (2, Action::Upload(_)) => Outcome::Uploaded,
                    (4, Action::Commit(proposal)) => {
                        p.remote.apply(job.group.as_ref().unwrap()).unwrap();
                        Outcome::Accepted(proposal.mutation)
                    }
                    _ => panic!("wrong stage {stage}"),
                },
                _ => return world::complete(p, &case, job),
            };
            p.scheduler
                .complete(token, &BTreeMap::from([(token, result)]))
                .unwrap();
            p.scheduler.check().unwrap();
        });
        assert!(p.scheduler.entry(failed).unwrap().paused());
        p.scheduler.observe(failed, Event::Retry).unwrap();
        for tick in stage + 1..stage + 16 {
            let next = world::issue(&mut p, tick, limit);
            if next.is_empty() {
                break;
            }
            for job in next {
                if let Action::Resolve(proposal) = job.effects[0].action {
                    // This fixture failed before the server saw the mutation.
                    assert_eq!(job.id().entry, failed);
                    let outcome = Outcome::Rejected {
                        mutation: proposal.mutation,
                        head: proposal.edit.base,
                        same_root: true,
                    };
                    p.scheduler
                        .complete(job.id(), &BTreeMap::from([(job.id(), outcome)]))
                        .unwrap();
                } else {
                    world::complete(&mut p, &case, &job);
                }
            }
        }
        world::check_final(&p, &case);
    }
}

#[test]
fn independent_rotations_recover_in_any_order_without_splitting_a_group() {
    use sync_core::scheduler::Error;
    let limit = world::limits(3);
    let case = Case::swaps();
    let mut admitted = Planner::new(case.rows.iter().copied()).unwrap();
    let original = world::issue(&mut admitted, 1, limit);
    assert_eq!(original.len(), 3);
    assert!(original.iter().all(|c| c.effects.len() == 2));
    independent(&admitted, &original, limit);

    // The crash can leave any subset of the three atomic renames on disk.
    for mask in 0..8 {
        let mut p = admitted.clone();
        let mut receipts = world::Receipts::default();
        receipts.crash(&mut p, &original, |command| {
            let index = original
                .iter()
                .position(|c| c.id() == command.id())
                .unwrap();
            mask & (1 << index) != 0
        });
        let recovery = world::issue(&mut p, 2, limit);
        assert_eq!(recovery.len(), 3);
        independent(&p, &recovery, limit);
        let saved = p.clone();
        for command in &recovery {
            assert_eq!(command.effects.len(), 2);
            let partial = BTreeMap::from([(command.id(), Outcome::NotApplied)]);
            assert_eq!(
                p.scheduler.complete(command.id(), &partial),
                Err(Error::PartialCompletion)
            );
        }
        for old in &original {
            assert!(
                p.scheduler
                    .complete(old.id(), &BTreeMap::new())
                    .unwrap()
                    .is_empty()
            );
        }
        assert_eq!(p, saved);
        let mut p = every_order(&p, &recovery, move |p, job| receipts.recover(p, job));
        for tick in 3..12 {
            let work = world::issue(&mut p, tick, limit);
            if work.is_empty() {
                break;
            }
            for c in work {
                world::complete(&mut p, &case, &c);
            }
        }
        world::check_final(&p, &case);
    }
}
