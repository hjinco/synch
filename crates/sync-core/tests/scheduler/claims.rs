use super::*;

#[test]
fn a_partial_conflict_registers_the_copy_and_reuses_it_after_replanning() {
    let mut rig = Rig::new([1]);
    rig.local = Namespace::new(Side::Local, [binding(1, file(1, 2))]).unwrap();
    rig.remote(1, head(2, file(1, 3)));
    rig.advance(Outcome::Hashed(file(1, 2)));
    rig.advance(Outcome::Downloaded(file(1, 3).digest));
    assert!(rig.run().is_empty());
    let copy = binding(2, file(2, 2));
    let token = rig.engine.ready().next().unwrap().token;
    rig.copies.insert(token, Capture::Create(copy));
    let install = rig.one();
    let Action::Install(i) = install.effects[0].action else {
        panic!()
    };
    assert_eq!(
        rig.finish(&install, Outcome::PreservedOnly(i.journal)),
        vec![copy]
    );
    rig.local = Namespace::new(Side::Local, [binding(1, file(1, 2)), copy]).unwrap();
    for job in rig.run() {
        let file = rig.local.file(job.id().entry).unwrap();
        rig.finish(&job, Outcome::Hashed(file));
    }
    let download = rig
        .round(|e| (e.token.entry.0 == 1).then(Quote::default))
        .persisted()
        .pop()
        .unwrap();
    rig.finish(&download, Outcome::Downloaded(file(1, 3).digest));
    let retry = rig.engine.entry(EntryId(1)).unwrap().active().unwrap();
    rig.copies.insert(retry.token, Capture::Reuse(copy));
    let job = rig.one();
    assert_eq!(job.id(), retry.token);
    assert!(job.resources.entries.contains(&copy.id));
    assert!(
        rig.engine
            .complete(job.id(), &installed(&job))
            .unwrap()
            .is_empty()
    );
    rig.engine.check().unwrap();
}
fn copy_candidate() -> Rig {
    let mut rig = Rig::new([1]);
    rig.local = Namespace::new(Side::Local, [binding(1, file(1, 2))]).unwrap();
    rig.remote(1, head(2, file(1, 3)));
    rig.advance(Outcome::Hashed(file(1, 2)));
    rig.advance(Outcome::Downloaded(file(1, 3).digest));
    let token = rig.engine.ready().next().unwrap().token;
    rig.copies
        .insert(token, Capture::Create(binding(2, file(2, 2))));
    rig
}

#[test]
fn a_conflict_copy_needs_an_unclaimed_identity_on_both_sides() {
    let mut rig = copy_candidate();
    let tombstone = Head {
        revision: 2,
        content: None,
    };
    rig.engine.track(EntryId(2), tombstone).unwrap();
    assert!(rig.run().is_empty());
    let mut rig = copy_candidate();
    rig.remote = Namespace::new(
        Side::Remote,
        [binding(1, file(1, 3)), binding(2, file(4, 2))],
    )
    .unwrap();
    assert!(rig.run().is_empty());
    let mut rig = copy_candidate();
    let issued = rig.one();
    assert_eq!(
        rig.engine.track(EntryId(2), Head::NEW),
        Err(Error::DuplicateEntry)
    );
    let mut corrupt = rig.engine.snapshot();
    corrupt.entries.insert(
        EntryId(2),
        sync_core::Entry::synced(EntryId(2), tombstone)
            .unwrap()
            .checkpoint(),
    );
    assert_eq!(Scheduler::restore(corrupt), Err(Error::InvalidJournal));
    rig.finish(&issued, Outcome::Failed);
    rig.reopen();
    assert_eq!(
        rig.engine.track(EntryId(2), Head::NEW),
        Err(Error::DuplicateEntry)
    );
}

#[test]
fn a_recreation_cannot_allocate_an_identity_held_for_a_conflict() {
    let mut rig = copy_candidate();
    let _install = rig.one();
    rig.engine
        .track(
            EntryId(3),
            Head {
                revision: 2,
                content: None,
            },
        )
        .unwrap();
    rig.observe(3, Event::LocalChanged);
    rig.advance(Outcome::Hashed(file(3, 2)));
    let request = rig.one();
    let before = rig.engine.clone();
    assert_eq!(
        rig.engine.complete(
            request.id(),
            &BTreeMap::from([(request.id(), Outcome::Allocated(EntryId(2)))])
        ),
        Err(Error::DuplicateEntry)
    );
    assert_eq!(rig.engine, before);
    assert_eq!(
        rig.finish(&request, Outcome::Allocated(EntryId(4))),
        vec![binding(4, file(3, 2))]
    );
}
#[test]
fn a_missed_save_between_verify_and_dispatch_blocks_a_stale_delete() {
    let mut rig = Rig::new([1]);
    rig.observe(1, Event::LocalChanged);
    rig.advance(Outcome::Missing);
    rig.advance(Outcome::Sealed(Mutation(1)));
    rig.advance(Outcome::Missing);
    rig.local = Namespace::new(Side::Local, [binding(1, file(1, 3))]).unwrap();
    let batch = rig.round(|_| Some(Quote::default()));
    assert_eq!(
        batch.waiting.values().next(),
        Some(&Wait::Path(Blocked::ChangedSource))
    );
    assert!(batch.persisted().is_empty());
    assert!(rig.engine.snapshot().journals.is_empty());
    rig.observe(1, Event::LocalChanged);
    assert_eq!(rig.one().effects[0].action, Action::Hash);
}

#[test]
fn a_changing_preserved_copy_does_not_block_unrelated_work() {
    let mut rig = copy_candidate();
    let token = rig.engine.ready().next().unwrap().token;
    let copy = binding(2, file(2, 2));
    rig.local = Namespace::new(Side::Local, [binding(1, file(1, 2)), copy]).unwrap();
    rig.engine.track(copy.id, head(1, copy.file)).unwrap();
    rig.remote(
        2,
        Head {
            revision: 2,
            content: None,
        },
    );
    let check = rig
        .round(|e| (e.token.entry == copy.id).then(Quote::default))
        .persisted()
        .pop()
        .unwrap();
    rig.finish(&check, Outcome::Hashed(copy.file));
    rig.copies.insert(token, Capture::Reuse(copy));
    rig.engine.track(EntryId(3), base(3)).unwrap();
    rig.observe(3, Event::LocalChanged);
    let batch = rig.round(|_| Some(Quote::default()));
    assert_eq!(batch.waiting[&token], Wait::Path(Blocked::AwaitingCopy));
    assert_eq!(
        batch
            .persisted()
            .iter()
            .map(|cmd| cmd.id().entry)
            .collect::<Vec<_>>(),
        [EntryId(2), EntryId(3)]
    );
}

#[test]
fn a_recovered_conflict_rechecks_the_unrelated_owner_at_the_old_name() {
    let mut rig = Rig::new([1]);
    let moved = file(2, 2);
    rig.local = Namespace::new(Side::Local, [binding(1, moved), binding(2, file(1, 2))]).unwrap();
    rig.remote = Namespace::new(Side::Remote, [binding(1, file(1, 3))]).unwrap();
    rig.remote(1, head(2, file(1, 3)));
    rig.advance(Outcome::Hashed(moved));
    rig.advance(Outcome::Downloaded(file(1, 3).digest));
    rig.engine.track(EntryId(2), Head::NEW).unwrap();
    rig.observe(2, Event::LocalChanged);
    rig.advance(Outcome::Hashed(file(1, 2)));
    let route = rig
        .local
        .resolve(
            &rig.remote,
            rig.engine.entry(EntryId(1)).unwrap(),
            rig.engine.entry(EntryId(2)).unwrap(),
            PathId(3),
        )
        .unwrap();
    rig.observe(1, Event::Reroute(route));
    let token = rig
        .engine
        .entry(EntryId(1))
        .unwrap()
        .active()
        .unwrap()
        .token;
    // Matching bytes cannot turn the unrelated occupant into a capture.
    rig.copies
        .insert(token, Capture::Reuse(binding(2, file(1, 2))));
    let blocked = rig.round(|e| (e.token == token).then(Quote::default));
    assert_eq!(
        blocked.waiting.get(&token),
        Some(&Wait::Path(Blocked::AwaitingCopy))
    );
    assert!(blocked.persisted().is_empty());
    rig.copies
        .insert(token, Capture::Create(binding(3, file(3, 2))));
    let _issued = rig.one();
    rig.reopen();
    rig.local = Namespace::new(Side::Local, [binding(1, moved), binding(2, file(1, 9))]).unwrap();
    let recovery = rig.one();
    assert_eq!(
        rig.local.apply(recovery.group.as_ref().unwrap()),
        Err(sync_core::namespace::Error::Stale)
    );
}

#[test]
fn a_restored_remote_blocks_an_unissued_local_removal() {
    let mut rig = Rig::new([1]);
    rig.remote(
        1,
        Head {
            revision: 2,
            content: None,
        },
    );
    rig.advance(Outcome::Hashed(file(1, 1)));
    rig.remote = Namespace::new(Side::Remote, [binding(1, file(1, 3))]).unwrap();
    let batch = rig.round(|_| Some(Quote::default()));
    assert_eq!(
        batch.waiting.values().next(),
        Some(&Wait::Path(Blocked::ChangedSource))
    );
    assert!(batch.persisted().is_empty());
    rig.remote(1, head(3, file(1, 3)));
    rig.advance(Outcome::Hashed(file(1, 1)));
    assert!(matches!(rig.one().effects[0].action, Action::Download(_)));
}
