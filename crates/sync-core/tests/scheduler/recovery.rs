use super::*;

#[test]
fn a_queued_commit_is_disposable_but_a_dispatched_one_requires_a_receipt() {
    for dispatch in [false, true] {
        let mut rig = Rig::new([1]);
        rig.pending_commit();
        if dispatch {
            let _issued = rig.one();
        }
        let saved = rig.engine.snapshot();
        assert_eq!(saved.journals.len(), usize::from(dispatch));
        let mut broken = saved;
        broken.journals.clear();
        broken.unissued.clear();
        assert_eq!(Scheduler::restore(broken), Err(Error::InvalidJournal));
        rig.reopen();
        let work = rig.one();
        if dispatch {
            let Action::Resolve(p) = work.effects[0].action else {
                panic!()
            };
            assert_eq!(p.mutation, Mutation(23));
            rig.finish(&work, Outcome::Accepted(p.mutation));
            assert_eq!(
                rig.engine.entry(EntryId(1)).unwrap().base(),
                head(2, file(1, 2))
            );
        } else {
            assert_eq!(work.effects[0].action, Action::Hash);
        }
    }
}

#[test]
fn a_save_invalidates_queued_publication_without_issuing_a_recovery_request() {
    let mut rig = Rig::new([1]);
    rig.pending_commit();
    rig.observe(1, Event::LocalChanged);
    assert_eq!(rig.one().effects[0].action, Action::Hash);
    assert!(rig.engine.snapshot().journals.is_empty());
}

#[test]
fn an_ambiguous_commit_holds_its_paths_even_without_a_running_worker() {
    let mut rig = Rig::new([1, 2]);
    rig.pending_commit();
    rig.advance(Outcome::Failed);
    assert_eq!(rig.engine.running().count(), 0);
    rig.observe(2, Event::LocalChanged);
    let blocked = rig.round(|_| {
        Some(Quote {
            reads: BTreeSet::from([PathId(1)]),
            ..Default::default()
        })
    });
    assert_eq!(blocked.waiting.values().next(), Some(&Wait::Reserved));
    assert!(blocked.persisted().is_empty());
    rig.observe(1, Event::Retry);
    let retry = rig.round(|_| Some(Quote::default())).persisted();
    assert_eq!(retry.len(), 2);
    assert!(matches!(retry[0].effects[0].action, Action::Resolve(_)));
}

fn rotation() -> Rig {
    let mut rig = Rig::new([1, 2, 3]);
    for id in [1, 2] {
        rig.remote(id, head(2, file(3 - id, 1)));
    }
    for cmd in rig.run() {
        rig.finish(&cmd, Outcome::Hashed(file(cmd.id().entry.0, 1)));
    }
    rig
}

#[test]
fn a_rotation_is_reserved_priced_and_recovered_as_one_unit() {
    let mut rig = rotation();
    rig.limits.bytes = u64::MAX;
    let huge = rig.round(|_| {
        Some(Quote {
            bytes: u64::MAX,
            ..Default::default()
        })
    });
    assert_eq!(huge.waiting.len(), 2);
    assert!(huge.waiting.values().all(|r| *r == Wait::OverBudget));
    assert!(huge.persisted().is_empty());
    let missing = rig.round(|e| (e.token.entry.0 == 1).then(Quote::default));
    assert_eq!(missing.waiting.len(), 2);
    assert!(missing.persisted().is_empty());
    let job = rig.one();
    assert_eq!(job.effects.len(), 2);
    assert_eq!(job.resources.writes, BTreeSet::from([PathId(1), PathId(2)]));
    let original = rig.engine.clone();
    let mut partial = installed(&job);
    partial.remove(&job.id());
    assert_eq!(
        rig.engine.complete(job.id(), &partial),
        Err(Error::PartialCompletion)
    );
    partial.insert(job.id(), Outcome::Failed);
    assert_eq!(
        rig.engine.complete(job.id(), &partial),
        Err(Error::PartialCompletion)
    );
    assert_eq!(rig.engine, original);
    let mut torn = rig.engine.snapshot();
    torn.journals
        .get_mut(&job.id().entry)
        .unwrap()
        .members
        .remove(&EntryId(2));
    assert_eq!(Scheduler::restore(torn), Err(Error::InvalidJournal));
    // The whole group reached the disk, but its completion did not.
    rig.local.apply(job.group.as_ref().unwrap()).unwrap();
    rig.reopen();
    let commands = rig.run();
    let recovery = &commands[0];
    assert_eq!(recovery.effects.len(), 2);
    assert!(
        recovery
            .effects
            .iter()
            .all(|e| matches!(e.action, Action::RecoverInstall(_)))
    );
    assert_ne!(recovery.id(), job.id());
    rig.engine.complete(job.id(), &installed(&job)).unwrap();
    assert_eq!(rig.engine.snapshot().journals.len(), 1);
    rig.engine
        .complete(recovery.id(), &installed(recovery))
        .unwrap();
    for job in commands.iter().skip(1).chain(rig.run().iter()) {
        rig.finish(
            job,
            Outcome::Hashed(rig.local.file(job.id().entry).unwrap()),
        );
    }
    assert!(rig.engine.settled());
    for id in [1, 2] {
        assert_eq!(
            rig.engine.entry(EntryId(id)).unwrap().base(),
            head(2, file(3 - id, 1))
        );
    }
}

#[test]
fn a_failed_predecessor_never_unlocks_its_successor() {
    let mut rig = Rig::new([1, 2]);
    rig.remote(1, head(2, file(2, 1)));
    rig.remote(
        2,
        Head {
            revision: 2,
            content: None,
        },
    );
    for job in rig.run() {
        rig.finish(&job, Outcome::Hashed(file(job.id().entry.0, 1)));
    }
    let batch = rig.round(|_| Some(Quote::default()));
    assert!(matches!(
        batch.waiting.values().next(),
        Some(Wait::Dependency(_))
    ));
    let removal = batch.persisted().pop().unwrap();
    assert_eq!(removal.id().entry, EntryId(2));
    rig.finish(&removal, Outcome::Failed);
    let blocked = rig.round(|_| Some(Quote::default()));
    assert_eq!(
        blocked.waiting.values().next(),
        Some(&Wait::Path(Blocked::Occupied(EntryId(2))))
    );
    assert!(blocked.persisted().is_empty());
    rig.observe(2, Event::Retry);
    let recover = rig.one();
    rig.local.apply(recover.group.as_ref().unwrap()).unwrap();
    rig.engine
        .complete(recover.id(), &installed(&recover))
        .unwrap();
    let jobs = rig.run();
    assert_eq!(jobs.len(), 1); // the predecessor's verification shares the old path
    assert_eq!(jobs[0].id().entry, EntryId(1));
    rig.local.apply(jobs[0].group.as_ref().unwrap()).unwrap();
    assert_eq!(rig.local.owner(PathId(2)), Some(EntryId(1)));
}
#[test]
fn recovery_can_read_an_exclusively_reserved_path_but_no_unrelated_path() {
    let mut rig = Rig::new([1]);
    rig.pending_commit();
    rig.advance(Outcome::Failed);
    rig.reopen();
    let read = |path| {
        Some(Quote {
            reads: BTreeSet::from([PathId(path)]),
            ..Default::default()
        })
    };
    assert!(rig.round(|_| read(2)).persisted().is_empty());
    let batch = rig.round(|_| read(1));
    assert_eq!(batch.persisted().len(), 1);
}
