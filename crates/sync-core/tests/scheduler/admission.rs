use super::*;

#[test]
fn equal_priority_uses_identity_not_insertion_order() {
    let run = |ids: [u128; 3]| {
        let mut rig = Rig::new(ids);
        rig.limits.cpu = 2;
        for id in ids {
            rig.observe(id, Event::LocalChanged);
        }
        let commands = rig.run();
        assert_eq!(
            commands.iter().map(|c| c.id().entry.0).collect::<Vec<_>>(),
            [1, 2]
        );
        assert!(rig.run().is_empty());
        commands
    };
    assert_eq!(run([1, 3, 2]), run([3, 2, 1]));
}

#[test]
fn readiness_is_priced_and_timed_explicitly() {
    let mut rig = Rig::new(1..=4);
    for i in 1..=4 {
        rig.observe(i, Event::LocalChanged);
    }
    let token = |id| Token {
        entry: EntryId(id),
        sequence: 1,
    };
    let quote = |e: Effect| match e.token.entry.0 {
        1 => None,
        2 => Some(Quote {
            bytes: u64::MAX,
            ..Default::default()
        }),
        3 => Some(Quote {
            not_before: 10,
            ..Default::default()
        }),
        _ => Some(Quote::default()),
    };
    let batch = rig.round(quote);
    assert_eq!(batch.wake_at(), Some(10));
    assert_eq!(batch.waiting[&token(1)], Wait::Estimate);
    assert_eq!(batch.waiting[&token(2)], Wait::OverBudget);
    assert_eq!(batch.persisted()[0].id(), token(4));
    rig.now = 10;
    assert_eq!(rig.round(quote).persisted()[0].id(), token(3));
    let before = rig.engine.clone();
    let result = rig.engine.admit(&Frame {
        now: 9,
        limits: rig.limits,
        local: &rig.local,
        remote: &rig.remote,
        copies: &rig.copies,
        quotes: &BTreeMap::new(),
    });
    assert_eq!(result, Err(Error::TimeReversed));
    assert_eq!(rig.engine, before);
}

#[test]
fn waiting_time_eventually_beats_fresh_high_priority_work() {
    let mut rig = Rig::new([1, 2]);
    rig.limits.workers = 1;
    let quote = |e: Effect| {
        Some(Quote {
            priority: if e.token.entry.0 == 2 { 255 } else { 0 },
            ..Default::default()
        })
    };
    for i in 1..=2 {
        rig.observe(i, Event::LocalChanged);
    }
    let job = rig.round(quote).persisted().pop().unwrap();
    assert_eq!(job.id().entry, EntryId(2));
    rig.finish(&job, Outcome::Hashed(file(2, 1)));
    rig.now = 256;
    rig.observe(2, Event::LocalChanged);
    assert_eq!(rig.round(quote).persisted()[0].id().entry, EntryId(1));
}

#[test]
fn memory_and_transfer_limits_are_shared_across_rounds() {
    let mut rig = Rig::new(1..=3);
    for id in 1..=3 {
        rig.observe(id, Event::LocalChanged);
    }
    let quote = |e: Effect| {
        Some(Quote {
            bytes: if e.token.entry == EntryId(1) { 80 } else { 30 },
            ..Default::default()
        })
    };
    let first = rig.round(quote).persisted();
    assert_eq!(first.len(), 1);
    assert!(rig.round(quote).persisted().is_empty());
    rig.finish(&first[0], Outcome::Hashed(file(1, 2)));
    for cmd in rig.run() {
        let id = cmd.id().entry.0;
        rig.finish(
            &cmd,
            if id == 1 {
                Outcome::Sealed(Mutation(1))
            } else {
                Outcome::Hashed(file(id, 2))
            },
        );
    }
    rig.limits.transfers = 0;
    for cmd in rig.run() {
        assert!(matches!(cmd.effects[0].action, Action::Seal(_)));
        rig.finish(&cmd, Outcome::Sealed(Mutation(cmd.id().entry.0)));
    }
    assert!(rig.run().is_empty());
    rig.limits.transfers = 1;
    let first_upload = rig.one();
    assert!(matches!(first_upload.effects[0].action, Action::Upload(_)));
    assert!(rig.run().is_empty());
    rig.finish(&first_upload, Outcome::Uploaded);
    let work = rig.run();
    assert_eq!(work.len(), 2);
    assert_eq!(work.iter().map(|c| c.cost.transfers).sum::<u32>(), 1);
}

#[test]
fn stale_completion_releases_only_the_old_physical_worker() {
    let mut rig = Rig::new([1]);
    rig.observe(1, Event::LocalChanged);
    let old = rig.one();
    rig.observe(1, Event::LocalChanged);
    assert!(rig.run().is_empty());
    rig.finish(&old, Outcome::Hashed(file(1, 2)));
    let new = rig.one();
    assert_eq!(new.effects[0].action, Action::Hash);
    assert_ne!(old.id(), new.id());
    rig.finish(&old, Outcome::Failed);
    assert_eq!(rig.engine.running().next(), Some(&new));
    rig.finish(&new, Outcome::Hashed(file(1, 1)));
    assert!(rig.engine.settled());
}
#[test]
fn reads_can_overlap_but_a_waiting_writer_fences_new_reads() {
    let mut rig = Rig::new([1, 2, 3]);
    let quote = |_: Effect| {
        Some(Quote {
            reads: BTreeSet::from([PathId(1)]),
            ..Default::default()
        })
    };
    rig.observe(2, Event::LocalChanged);
    rig.observe(3, Event::LocalChanged);
    let readers = rig.round(quote).persisted();
    assert_eq!(readers.len(), 2);
    rig.remote(
        1,
        Head {
            revision: 2,
            content: None,
        },
    );
    rig.advance(Outcome::Hashed(file(1, 1)));
    rig.finish(&readers[0], Outcome::Hashed(file(2, 2)));
    let blocked = rig.round(quote);
    assert_eq!(blocked.waiting.len(), 2);
    assert!(blocked.persisted().is_empty());
    rig.finish(&readers[1], Outcome::Hashed(file(3, 1)));
    let admitted = rig.round(quote).persisted();
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].id().entry, EntryId(1));
}

#[test]
fn an_alternate_order_cannot_override_capacity_or_missing_estimates() {
    let mut rig = Rig::new(1..=4);
    for id in 1..=4 {
        rig.observe(id, Event::LocalChanged);
    }
    rig.limits.workers = 1;
    let batch = rig.ranked(
        |e| (e.token.entry != EntryId(4)).then_some(Quote::default()),
        |bid| bid.token.entry,
    );
    assert_eq!(
        batch
            .waiting
            .values()
            .filter(|w| **w == Wait::Capacity)
            .count(),
        2
    );
    assert!(batch.waiting.values().any(|w| *w == Wait::Estimate));
    let chosen = batch.persisted();
    assert_eq!(chosen.len(), 1);
    assert_eq!(chosen[0].id().entry, EntryId(3));
    assert!(rig.run().is_empty());
}

#[test]
fn reversing_priority_cannot_cross_a_recovery_fence() {
    let mut rig = Rig::new([1, 2]);
    rig.pending_commit();
    rig.advance(Outcome::Failed);
    rig.observe(2, Event::LocalChanged);
    rig.observe(1, Event::Retry);
    let batch = rig.ranked(
        |effect| {
            Some(Quote {
                reads: if effect.token.entry == EntryId(2) {
                    BTreeSet::from([PathId(1)])
                } else {
                    BTreeSet::new()
                },
                ..Default::default()
            })
        },
        |bid| !bid.recovery,
    );
    assert_eq!(batch.waiting.values().next(), Some(&Wait::Reserved));
    let chosen = batch.persisted();
    assert_eq!(chosen.len(), 1);
    assert!(matches!(chosen[0].effects[0].action, Action::Resolve(_)));
}
