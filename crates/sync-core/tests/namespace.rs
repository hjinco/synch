mod support;
use std::collections::BTreeMap;
use support::*;
use sync_core::namespace::{Blocked, Capture, Error as PathError, Namespace, Side};
use sync_core::*;

fn binding(id: u128, file: File) -> Binding {
    Binding {
        id: EntryId(id),
        file,
    }
}

fn live(id: u128, source: File) -> Entry {
    Entry::synced(
        EntryId(id),
        Head {
            revision: 1,
            content: Some(source),
        },
    )
    .unwrap()
}

fn observe(entry: &mut Entry, file: Option<File>) -> Option<Effect> {
    complete(entry, file.map_or(Outcome::Missing, Outcome::Hashed))
}

fn pull(entry: &mut Entry, local: Option<File>, remote: Option<File>) -> Option<Effect> {
    let event = Event::Remote {
        same_root: true,
        entry: entry.id(),
        head: Head {
            revision: 2,
            content: remote,
        },
    };
    send(entry, event);
    observe(entry, local)
}

fn move_file(id: u128, to: u128) -> Effect {
    let source = file(id, 1);
    let mut entry = live(id, source);
    pull(&mut entry, Some(source), Some(file(to, 1))).unwrap()
}

fn publish(id: u128, to: Option<File>) -> Effect {
    let mut e = live(id, file(id, 1));
    send(&mut e, Event::LocalChanged);
    observe(&mut e, to);
    let verify = complete(&mut e, Outcome::Sealed(Mutation(id))).unwrap();
    assert!(matches!(verify.action, Action::Verify(_)));
    observe(&mut e, to).unwrap()
}

#[test]
fn local_edit_follows_a_remote_move_and_rebases_after_recovery() {
    let mut e = entry();
    let moved = file(2, 1);
    let edited = file(2, 2);
    let Action::Install(i) = pull(&mut e, Some(B), Some(moved)).unwrap().action else {
        panic!()
    };
    assert_eq!(i.output, Some(edited));
    assert_eq!(i.method, Method::Move);
    assert_eq!(i.pull.expected, Some(B));
    send(&mut e, Event::Reopen);
    complete(&mut e, Outcome::Installed(i.journal));
    let Action::Seal(edit) = observe(&mut e, Some(edited)).unwrap().action else {
        panic!()
    };
    assert_eq!(edit.base.content, Some(moved));
    assert_eq!(edit.content, Some(edited));
    assert!(!edit.metadata_only());
}

#[test]
fn remote_edit_at_a_local_name_only_needs_a_metadata_commit() {
    let mut e = entry();
    let moved = file(2, 1);
    let final_file = file(2, 3);
    pull(&mut e, Some(moved), Some(C));
    let Action::Install(i) = complete(&mut e, Outcome::Downloaded(C.digest))
        .unwrap()
        .action
    else {
        panic!()
    };
    assert_eq!(i.output, Some(final_file));
    complete(&mut e, Outcome::Installed(i.journal));
    observe(&mut e, Some(final_file));
    let next = complete(&mut e, Outcome::Sealed(Mutation(7))).unwrap();
    assert!(matches!(next.action, Action::Verify(_)));
    observe(&mut e, Some(final_file));
    complete(&mut e, Outcome::Accepted(Mutation(7)));
    observe(&mut e, Some(final_file));
    assert!(e.settled());
    assert_eq!(e.base().revision, 3);
}

#[test]
fn an_unreadable_source_cannot_authorize_deletion_and_a_reappearing_file_cancels_it() {
    let mut e = entry();
    send(&mut e, Event::LocalChanged);
    complete(&mut e, Outcome::Failed);
    assert!(e.paused());
    send(&mut e, Event::Retry);
    observe(&mut e, None);
    complete(&mut e, Outcome::Sealed(Mutation(20)));
    observe(&mut e, Some(A));
    assert!(e.settled());
    assert_eq!(e.base(), START);
}

#[test]
fn a_late_recreation_after_deletion_gets_a_new_identity_in_the_same_transaction() {
    let mut e = entry();
    send(&mut e, Event::LocalChanged);
    observe(&mut e, None);
    complete(&mut e, Outcome::Sealed(Mutation(2)));
    observe(&mut e, None);
    send(&mut e, Event::LocalChanged);
    complete(&mut e, Outcome::Accepted(Mutation(2)));
    let allocate = observe(&mut e, Some(B)).unwrap();
    assert_eq!(allocate.action, Action::Recreate(B));
    let reply = |id| Event::Completed(allocate.token, Outcome::Allocated(id));
    assert_eq!(e.step(reply(e.id())), Err(Error::WrongOutcome));
    let update = e.step(reply(EntryId(99))).unwrap();
    assert_eq!(update.created(), Some(binding(99, B)));
    let (old, _) = update.persisted();
    assert!(old.settled() && old.base().deleted());
    assert!(old.step(reply(EntryId(99))).unwrap().created().is_none());
}

#[test]
fn remote_deletion_requires_a_fresh_copy_of_the_unsent_edit() {
    let mut e = entry();
    let effect = pull(&mut e, Some(B), None).unwrap();
    let mut ns = Namespace::new(Side::Local, [binding(1, B)]).unwrap();
    let plan = ns.plan([effect], &BTreeMap::new()).unwrap();
    assert_eq!(plan.blocked[&e.id()], Blocked::AwaitingCopy);
    assert!(plan.groups.is_empty());
    let saved = binding(2, file(2, 2));
    let copies = |b| BTreeMap::from([(effect.token, Capture::Create(b))]);
    for bad in [
        binding(2, B),
        binding(1, file(2, 2)),
        binding(2, file(2, 3)),
    ] {
        assert_eq!(ns.plan([effect], &copies(bad)), Err(PathError::InvalidCopy));
    }
    let plan = ns.plan([effect], &copies(saved)).unwrap();
    ns.apply(&plan.groups[0]).unwrap();
    assert_eq!(ns.file(saved.id), Some(saved.file));
    assert_eq!(ns.owner(A.path), None);
    assert_eq!(ns.apply(&plan.groups[0]), Err(PathError::Stale));
    let mut retry = Namespace::new(Side::Local, [binding(1, B), saved]).unwrap();
    let existing = BTreeMap::from([(effect.token, Capture::Reuse(saved))]);
    let plan = retry.plan([effect], &existing).unwrap();
    retry.apply(&plan.groups[0]).unwrap();
    assert_eq!(ns, retry);
}

#[test]
fn prefer_remote_keeps_a_trash_obligation_for_a_local_rename() {
    let mut e = entry();
    send(
        &mut e,
        Event::Configure(Policy {
            merge_text: false,
            conflict: ConflictPolicy::PreferRemote,
        }),
    );
    let Action::Install(i) = pull(&mut e, Some(file(2, 1)), None).unwrap().action else {
        panic!()
    };
    assert_eq!(i.method, Method::Conflict(ConflictPolicy::PreferRemote));
    assert_eq!(i.pull.expected, Some(file(2, 1)));
    assert_eq!(i.output, None);
}

#[test]
fn a_chain_vacates_each_name_before_assigning_the_next_owner() {
    for side in [Side::Local, Side::Remote] {
        let mut ns = Namespace::new(side, (1..=3).map(|i| binding(i, file(i, 1)))).unwrap();
        let effects = if side == Side::Remote {
            [
                publish(1, Some(file(2, 1))),
                publish(2, Some(file(3, 1))),
                publish(3, None),
            ]
        } else {
            [
                move_file(1, 2),
                move_file(2, 3),
                pull(&mut live(3, file(3, 1)), Some(file(3, 1)), None).unwrap(),
            ]
        };
        let plan = ns.plan(effects, &BTreeMap::new()).unwrap();
        assert_eq!(
            plan,
            ns.plan(effects.into_iter().rev(), &BTreeMap::new())
                .unwrap()
        );
        assert!(plan.blocked.is_empty());
        assert_eq!(plan.groups.len(), 3);
        let before = ns.clone();
        assert_eq!(ns.apply(&plan.groups[2]), Err(PathError::Stale));
        assert_eq!(before, ns);
        let mut previous = None;
        for group in plan.groups {
            assert_eq!(group.after(), previous);
            previous = Some(group.id());
            ns.apply(&group).unwrap();
        }
        assert_eq!(ns.file(EntryId(3)), None);
        assert_eq!(ns.owner(PathId(2)), Some(EntryId(1)));
        assert_eq!(ns.owner(PathId(3)), Some(EntryId(2)));
    }
}

#[test]
fn a_rotation_is_one_conditional_group_even_with_identical_contents() {
    let mut ns = Namespace::new(Side::Local, (1..=3).map(|i| binding(i, file(i, 1)))).unwrap();
    let plan = ns
        .plan(
            [move_file(3, 1), move_file(1, 2), move_file(2, 3)],
            &BTreeMap::new(),
        )
        .unwrap();
    assert!(plan.blocked.is_empty());
    assert_eq!(plan.groups.len(), 1);
    let group = &plan.groups[0];
    assert_eq!(group.members().len(), 3);
    let mut changed = Namespace::new(
        Side::Local,
        [
            binding(1, A),
            binding(2, file(2, 9)),
            binding(3, file(3, 1)),
        ],
    )
    .unwrap();
    let before = changed.clone();
    assert_eq!(changed.apply(group), Err(PathError::Stale));
    assert_eq!(changed, before);
    ns.apply(group).unwrap();
    for i in 1..=3 {
        assert_eq!(ns.owner(PathId(i % 3 + 1)), Some(EntryId(i)));
    }
}

#[test]
fn remote_cycle_and_contested_claims_do_not_block_an_unrelated_edit() {
    let ns = Namespace::new(Side::Remote, (1..=5).map(|i| binding(i, file(i, 1)))).unwrap();
    let plan = ns
        .plan(
            [
                publish(1, Some(file(2, 1))),
                publish(2, Some(file(1, 1))),
                publish(3, Some(file(6, 1))),
                publish(4, Some(file(6, 1))),
                publish(5, None),
            ],
            &BTreeMap::new(),
        )
        .unwrap();
    assert_eq!(plan.groups.len(), 1);
    assert_eq!(plan.groups[0].id().entry, EntryId(5));
    for id in [1, 2] {
        assert_eq!(plan.blocked[&EntryId(id)], Blocked::RemoteCycle);
    }
    for id in [3, 4] {
        assert_eq!(plan.blocked[&EntryId(id)], Blocked::Contested(PathId(6)));
    }
}

#[test]
fn unknown_owners_and_changed_sources_hold_the_whole_chain() {
    let ns = Namespace::new(
        Side::Local,
        [
            binding(1, A),
            binding(2, file(2, 1)),
            binding(3, file(3, 2)),
        ],
    )
    .unwrap();
    let plan = ns
        .plan([move_file(1, 2), move_file(2, 3)], &BTreeMap::new())
        .unwrap();
    assert_eq!(plan.blocked[&EntryId(2)], Blocked::Occupied(EntryId(3)));
    assert_eq!(plan.blocked[&EntryId(1)], Blocked::Occupied(EntryId(2)));
    let plan = ns
        .plan(
            [move_file(1, 2), move_file(2, 3), move_file(3, 4)],
            &BTreeMap::new(),
        )
        .unwrap();
    assert!(plan.groups.is_empty());
    assert_eq!(plan.blocked[&EntryId(3)], Blocked::ChangedSource);
    assert_eq!(
        Namespace::new(Side::Local, [binding(1, A), binding(2, B)]),
        Err(PathError::DuplicatePath)
    );
}

#[test]
fn every_four_file_assignment_preserves_path_uniqueness_and_order_independence() {
    // Four original paths plus a vacant one. Each of four entries can also
    // disappear. Exercise every combination of cycles, aliases and reuse.
    let original = Namespace::new(Side::Local, (1..=4).map(|i| binding(i, file(i, 1)))).unwrap();
    for mut pattern in 0..6_u128.pow(4) {
        let mut effects = vec![];
        for id in 1..=4 {
            let target = pattern % 6;
            pattern /= 6;
            let source = file(id, 1);
            let mut entry = live(id, source);
            let rename = (target != 0).then(|| file(target, 1));
            if let Some(effect) = pull(&mut entry, Some(source), rename) {
                effects.push(effect);
            }
        }
        let plan = original
            .plan(effects.iter().copied(), &BTreeMap::new())
            .unwrap();
        assert_eq!(
            plan,
            original
                .plan(effects.iter().rev().copied(), &BTreeMap::new())
                .unwrap()
        );
        let mut ns = original.clone();
        for group in &plan.groups {
            ns.apply(group).unwrap();
        }
        for e in effects {
            let Action::Install(i) = e.action else {
                panic!()
            };
            let expected = if plan.blocked.contains_key(&e.token.entry) {
                i.pull.expected
            } else {
                i.output
            };
            assert_eq!(ns.file(e.token.entry), expected);
            if let Some(f) = expected {
                assert_eq!(ns.owner(f.path), Some(e.token.entry));
            }
        }
    }
}

fn draft(id: u128, current: File) -> Entry {
    let mut e = Entry::synced(EntryId(id), Head::NEW).unwrap();
    send(&mut e, Event::LocalChanged);
    observe(&mut e, Some(current));
    e
}

#[test]
fn independent_create_at_a_reused_source_survives_a_conflicting_move_and_restart() {
    let mut first = entry();
    let moved = file(2, 2);
    let other = draft(2, A);
    pull(&mut first, Some(moved), Some(C));
    complete(&mut first, Outcome::Downloaded(C.digest));
    let mut local = Namespace::new(Side::Local, [binding(1, moved), binding(2, A)]).unwrap();
    let remote = Namespace::new(Side::Remote, [binding(1, C)]).unwrap();
    let route = local.resolve(&remote, &first, &other, PathId(3)).unwrap();
    let rerouted = send(&mut first, Event::Reroute(route)).unwrap();
    let Action::Install(i) = rerouted.action else {
        panic!()
    };
    assert_eq!(i.retained, Some(binding(2, A)));
    let copy = binding(3, file(3, 2));
    let plan = local
        .plan(
            [rerouted],
            &BTreeMap::from([(rerouted.token, Capture::Create(copy))]),
        )
        .unwrap();
    local.apply(&plan.groups[0]).unwrap();
    let (mut first, _) = Entry::restore(first.id(), first.checkpoint())
        .unwrap()
        .persisted();
    complete(&mut first, Outcome::Installed(i.journal));
    let Action::Seal(edit) = observe(&mut first, local.file(EntryId(1))).unwrap().action else {
        panic!()
    };
    assert!(edit.metadata_only());
    assert_eq!(edit.content, Some(file(2, 3)));
    assert_eq!(local.owner(A.path), Some(other.id()));
    assert_eq!(local.file(copy.id), Some(copy.file));
}

#[test]
fn unpublished_identity_vacates_a_claimed_name_before_the_other_install() {
    for create in [true, false] {
        let mut first = Entry::synced(EntryId(1), Head::NEW).unwrap();
        pull(&mut first, None, Some(A));
        let install = complete(&mut first, Outcome::Downloaded(A.digest)).unwrap();
        let mut other = if create {
            draft(2, B)
        } else {
            let mut other = live(2, file(2, 1));
            send(&mut other, Event::LocalChanged);
            observe(&mut other, Some(B));
            other
        };
        let mut local = Namespace::new(Side::Local, [binding(2, B)]).unwrap();
        let mut bindings = vec![binding(1, A)];
        if !create {
            bindings.push(binding(2, file(2, 1)));
        }
        let remote = Namespace::new(Side::Remote, bindings).unwrap();
        let route = local.resolve(&remote, &first, &other, PathId(3)).unwrap();
        let move_out = send(&mut other, Event::Reroute(route)).unwrap();
        let Action::Install(i) = move_out.action else {
            panic!()
        };
        assert_eq!(i.method, Method::Relocate);
        let plan = local.plan([install, move_out], &BTreeMap::new()).unwrap();
        assert_eq!(plan.groups.len(), 2);
        assert_eq!(plan.groups[1].after(), Some(move_out.token));
        for g in plan.groups {
            local.apply(&g).unwrap();
        }
        assert_eq!(local.owner(A.path), Some(first.id()));
        assert_eq!(
            local.file(other.id()),
            Some(file(if create { 3 } else { 2 }, 2))
        );
        send(&mut other, Event::Reopen);
        complete(&mut other, Outcome::Installed(i.journal));
        let Action::Seal(edit) = observe(&mut other, local.file(EntryId(2))).unwrap().action else {
            panic!()
        };
        assert_eq!(edit.content, local.file(other.id()));
        assert_eq!(edit.base.revision, if create { 0 } else { 1 });
    }
}

#[test]
fn a_restore_never_adopts_an_independent_creation_at_the_tombstone() {
    for before in [true, false] {
        for current in [A, B] {
            let mut e = Entry::synced(
                EntryId(1),
                Head {
                    revision: 2,
                    content: None,
                },
            )
            .unwrap();
            let restored = Event::Remote {
                same_root: true,
                entry: e.id(),
                head: Head {
                    revision: 3,
                    content: Some(A),
                },
            };
            send(
                &mut e,
                if before {
                    restored
                } else {
                    Event::LocalChanged
                },
            );
            observe(&mut e, Some(current));
            if !before {
                send(&mut e, restored);
            }
            assert_eq!(e.attempt(), Some(Action::Recreate(current)));
            let transition = e
                .step(Event::Completed(
                    e.active().unwrap().token,
                    Outcome::Allocated(EntryId(2)),
                ))
                .unwrap();
            assert_eq!(transition.created(), Some(binding(2, current)));
            let (original, effect) = transition.persisted();
            assert!(original.base().deleted());
            assert!(matches!(
                effect.unwrap().action,
                Action::Download(Pull { expected: None, .. })
            ));
        }
    }
}

#[test]
fn a_displaced_unsent_move_uses_a_spare_if_its_original_name_was_reused() {
    let mut first = entry();
    let target = file(3, 1);
    let install = pull(&mut first, Some(A), Some(target)).unwrap();
    let mut second = live(2, file(2, 2));
    let edited = file(3, 3);
    send(&mut second, Event::LocalChanged);
    observe(&mut second, Some(edited));
    let third = binding(3, file(2, 4));
    let mut local =
        Namespace::new(Side::Local, [binding(1, A), binding(2, edited), third]).unwrap();
    let remote =
        Namespace::new(Side::Remote, [binding(1, target), binding(2, file(2, 2))]).unwrap();
    assert!(local.resolve(&remote, &first, &second, PathId(2)).is_none());
    let route = local.resolve(&remote, &first, &second, PathId(4)).unwrap();
    let displacement = send(&mut second, Event::Reroute(route)).unwrap();
    let plan = local
        .plan([install, displacement], &BTreeMap::new())
        .unwrap();
    assert!(plan.blocked.is_empty());
    for group in plan.groups {
        local.apply(&group).unwrap();
    }
    assert_eq!(local.file(first.id()), Some(target));
    assert_eq!(local.file(second.id()), Some(file(4, 3)));
    assert_eq!(local.file(third.id), Some(third.file));
}
