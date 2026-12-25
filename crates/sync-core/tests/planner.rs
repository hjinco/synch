use std::collections::BTreeMap;
use sync_core::{
    Action, Digest, EntryId, Event, File, Head, Method, Observation, Outcome, PathId, Policy,
    Resolution,
    namespace::{Blocked, Error as PathError},
    planner::{
        Planner,
        ownership::{Edit, Name, Overlap, Owner, Remote},
        paths::{Window, Write},
    },
    scheduler::{Batch, Error, Limits, Quote, Scheduler, Wait},
};

fn file(path: u128, content: u8) -> File {
    File {
        path: PathId(path),
        digest: Digest([content; 32]),
    }
}

fn moved(id: u128, to: u128) -> (EntryId, Observation) {
    let f = file(id, id as u8);
    (
        EntryId(id),
        Observation {
            base: Head {
                revision: 1,
                content: Some(f),
            },
            local: Some(f),
            remote: Head {
                revision: 2,
                content: Some(File {
                    path: PathId(to),
                    ..f
                }),
            },
            same_root: true,
            policy: Policy::default(),
        },
    )
}

fn plan(planner: &mut Planner) -> Batch {
    let quotes = planner
        .scheduler
        .ready()
        .map(|e| (e.token, Quote::default()))
        .collect();
    planner
        .plan(
            1,
            Limits {
                workers: 8,
                transfers: 8,
                cpu: 8,
                bytes: 1_000_000,
            },
            &quotes,
            &BTreeMap::new(),
        )
        .unwrap()
}

#[test]
fn planning_a_rotation_and_a_chain_issues_only_independent_groups() {
    let rows = [
        moved(1, 2),
        moved(2, 1),
        moved(3, 4),
        moved(4, 5),
        moved(6, 7),
    ];
    let mut p = Planner::new(rows).unwrap();
    let mut reversed = Planner::new(rows.into_iter().rev()).unwrap();
    let batch = plan(&mut p);
    assert_eq!(batch, plan(&mut reversed));
    let effect = |n| {
        p.scheduler
            .entry(EntryId(n))
            .unwrap()
            .active()
            .unwrap()
            .token
    };
    assert_eq!(batch.waiting[&effect(3)], Wait::Dependency(effect(4)));
    let work = batch.persisted();
    assert_eq!(
        work.iter().map(|c| c.effects.len()).collect::<Vec<_>>(),
        [2, 1, 1]
    );
    for command in work.into_iter().rev() {
        let results = command
            .effects
            .iter()
            .map(|e| {
                let Action::Install(i) = e.action else {
                    panic!()
                };
                (e.token, Outcome::Installed(i.journal))
            })
            .collect();
        p.local.apply(command.group.as_ref().unwrap()).unwrap();
        p.scheduler.complete(command.id(), &results).unwrap();
    }
    assert_eq!(p.local.owner(PathId(1)), Some(EntryId(2)));
    assert_eq!(p.local.owner(PathId(2)), Some(EntryId(1)));
    assert_eq!(p.local.owner(PathId(4)), None);
    assert_eq!(p.local.owner(PathId(5)), Some(EntryId(4)));
    assert_eq!(p.local.owner(PathId(7)), Some(EntryId(6)));
    assert!(
        plan(&mut p)
            .persisted()
            .iter()
            .any(|c| c.id().entry == EntryId(3))
    );
}

#[test]
fn known_rewrite_is_not_a_rename_after_a_restart_or_an_intervening_save() {
    let (id, mut row) = moved(1, 2);
    row.local = Some(file(1, 4));
    row.same_root = false;
    assert_eq!(row.resolve(), Ok(Resolution::Conflict));
    let mut p = Planner::new([(id, row)]).unwrap();
    let job = plan(&mut p).persisted().pop().unwrap();
    assert!(matches!(job.effects[0].action, Action::Download(_)));
    p.scheduler = Scheduler::restore(p.scheduler.snapshot()).unwrap();
    let hash = plan(&mut p).persisted().pop().unwrap();
    let now = file(1, 9);
    p.scheduler
        .complete(
            hash.id(),
            &BTreeMap::from([(hash.id(), Outcome::Hashed(now))]),
        )
        .unwrap();
    let download = plan(&mut p).persisted().pop().unwrap();
    assert!(matches!(download.effects[0].action, Action::Download(_)));
    p.scheduler
        .complete(
            download.id(),
            &BTreeMap::from([(download.id(), Outcome::Downloaded(file(2, 1).digest))]),
        )
        .unwrap();
    let Some(Action::Install(i)) = p.scheduler.entry(id).unwrap().attempt() else {
        panic!()
    };
    assert!(matches!(i.method, Method::Conflict(_)));
    assert_eq!(i.pull.expected, Some(now));
    assert_eq!(i.output, row.remote.content);
}

#[test]
fn a_stale_path_dependency_cannot_redirect_a_running_or_newer_edit() {
    let (incoming, row) = moved(1, 2);
    let occupant = EntryId(2);
    let draft = Observation {
        base: Head::NEW,
        local: Some(file(2, 9)),
        remote: Head::NEW,
        policy: Policy::default(),
        same_root: false,
    };
    let mut p = Planner::new([(incoming, row), (occupant, draft)]).unwrap();
    let mut idle = p.clone();
    let batch = plan(&mut p);
    let (&token, &wait) = batch.waiting.first_key_value().unwrap();
    assert_eq!(wait, Wait::Path(Blocked::Occupied(occupant)));
    assert_eq!(batch.persisted()[0].id().entry, occupant);
    assert!(!p.reroute(token, wait, PathId(3)).unwrap());
    assert!(!idle.reroute(token, wait, PathId(2)).unwrap());
    assert!(idle.reroute(token, wait, PathId(3)).unwrap());
    let Some(Action::Install(i)) = idle.scheduler.entry(occupant).unwrap().attempt() else {
        panic!()
    };
    assert_eq!(i.output, Some(file(3, 9)));
    idle.scheduler
        .observe(incoming, Event::LocalChanged)
        .unwrap();
    assert!(!idle.reroute(token, wait, PathId(4)).unwrap());
}

#[test]
fn duplicate_ids_or_unresolved_path_owners_do_not_depend_on_input_order() {
    let a = moved(1, 3);
    let b = moved(2, 3);
    assert_eq!(Planner::new([a, a]), Err(Error::DuplicateEntry));
    for rows in [[a, b], [b, a]] {
        assert_eq!(
            Planner::new(rows),
            Err(Error::Path(PathError::DuplicatePath))
        );
    }
}

#[test]
fn reservations_check_both_identity_and_portable_paths_atomically() {
    let mut w = Window::default();
    assert!(w.reserve(1, "a".into(), Some("b".into())));
    assert!(!w.reserve(1, "c".into(), None));
    assert!(!w.reserve(2, "c".into(), Some("b/child".into())));
    assert!(w.reserve(2, "c".into(), None));
    assert!(w.reserve(3, "d".into(), None));
    assert_eq!(
        Write::publish(None, Some("a"), true),
        Some(Write::File("a"))
    );
    assert_eq!(
        Write::publish(Some("a"), Some("b"), true),
        Some(Write::Metadata {
            source: "a",
            target: Some("b")
        })
    );
    assert_eq!(
        Write::publish(Some("a"), None, false),
        Some(Write::Metadata {
            source: "a",
            target: None
        })
    );
}

fn name(path: &str) -> Name<'_> {
    Name {
        path,
        alias: path.to_ascii_lowercase(),
    }
}

fn changing<'a>(from: &'a str, to: &'a str) -> Owner<'a> {
    Owner {
        base: Some(name(from)),
        local: Some(name(to)),
        live: true,
        remote: Remote::Installed,
        edit: Edit::Upsert {
            queued: true,
            versioned: true,
            unsent_legacy: false,
        },
        editable: true,
        ..Default::default()
    }
}

#[test]
fn chain_order_is_symmetric_and_a_reciprocal_move_never_releases_its_source() {
    let first = changing("b", "c");
    let second = changing("a", "b");
    assert_eq!(
        Owner::overlap(Some(&first), &second),
        Overlap::RecreatedSource
    );
    assert_eq!(
        Owner::overlap(Some(&second), &first),
        Overlap::WaitingForRename
    );
    assert!(second.waits_for(&first, false));
    for name in ["c", "C"] {
        let reciprocal = changing(name, "b");
        assert_eq!(Owner::overlap(Some(&first), &reciprocal), Overlap::Other);
        assert!(reciprocal.waits_for(&first, false));
    }
}

#[test]
fn a_replayed_move_and_a_new_owner_require_disjoint_bindings() {
    let mut first = changing("b", "c");
    let other = changing("b", "b");
    first.remote = Remote::Journal {
        released_source: false,
    };
    assert_eq!(Owner::overlap(Some(&first), &other), Overlap::Other);
    first.remote = Remote::Journal {
        released_source: true,
    };
    assert_eq!(
        Owner::overlap(Some(&first), &other),
        Overlap::PublishedSource
    );
    first.local = Some(name("B"));
    assert_eq!(Owner::overlap(Some(&first), &other), Overlap::Other);
}

#[test]
fn a_subsequent_name_only_head_does_not_undo_prior_evidence_of_a_rewrite() {
    let (id, mut row) = moved(1, 2);
    row.same_root = false;
    row.local = Some(file(1, 9));
    let mut p = Planner::new([(id, row)]).unwrap();
    let head = Head {
        revision: 3,
        content: Some(file(3, 1)),
    };
    p.scheduler
        .observe(
            id,
            Event::Remote {
                same_root: true,
                entry: id,
                head,
            },
        )
        .unwrap();
    let hash = plan(&mut p).persisted().pop().unwrap();
    p.scheduler
        .complete(
            hash.id(),
            &BTreeMap::from([(hash.id(), Outcome::Hashed(row.local.unwrap()))]),
        )
        .unwrap();
    assert!(matches!(
        p.scheduler.entry(id).unwrap().attempt(),
        Some(Action::Download(_))
    ));
}

fn finish_hash(p: &mut Planner, file: File) {
    let work = plan(p).persisted();
    assert_eq!(work.len(), 1);
    let hash = &work[0];
    assert_eq!(hash.effects[0].action, Action::Hash);
    p.scheduler
        .complete(
            hash.id(),
            &BTreeMap::from([(hash.id(), Outcome::Hashed(file))]),
        )
        .unwrap();
}

#[test]
fn incremental_and_fresh_plans_agree_on_rewrites_with_unchanged_plaintext() {
    for same_root in [false, true] {
        for merge_text in [false, true] {
            let (id, mut row) = moved(1, 2);
            row.local = Some(file(1, 9));
            row.same_root = same_root;
            row.policy.merge_text = merge_text;
            let mut fresh = Planner::new([(id, row)]).unwrap();
            let mut incremental = Planner::new([(
                id,
                Observation {
                    remote: row.base,
                    same_root: true,
                    ..row
                },
            )])
            .unwrap();
            incremental
                .observe_remote([(id, row.remote, same_root)])
                .unwrap();
            finish_hash(&mut incremental, row.local.unwrap());
            assert_eq!(fresh.remote, incremental.remote);
            assert_eq!(fresh.local, incremental.local);
            let action = |p: &mut Planner| plan(p).persisted()[0].effects[0].action;
            let expected = action(&mut fresh);
            let actual = action(&mut incremental);
            match (expected, actual) {
                (Action::Install(a), Action::Install(b)) if same_root => {
                    assert_eq!(a.method, Method::Move);
                    assert_eq!(a.output, Some(file(2, 9)));
                    assert_eq!(
                        a,
                        sync_core::Install {
                            journal: a.journal,
                            ..b
                        }
                    );
                }
                (Action::Merge { .. }, _) if !same_root && merge_text => {
                    assert_eq!(actual, expected)
                }
                (Action::Download(_), _) if !same_root && !merge_text => {
                    assert_eq!(actual, expected)
                }
                _ => panic!("{expected:?} vs {actual:?}"),
            }
        }
    }
}

#[test]
fn a_recovered_install_uses_its_own_evidence_and_only_acknowledges_its_target() {
    for first in [false, true] {
        for second in [false, true] {
            let (id, mut row) = moved(1, 2);
            row.same_root = first;
            let mut p = Planner::new([(id, row)]).unwrap();
            let issued = plan(&mut p).persisted().pop().unwrap();
            let Action::Install(install) = issued.effects[0].action else {
                panic!()
            };
            assert_eq!(install.same_root, first);
            let latest = Head {
                revision: 3,
                content: Some(file(3, 1)),
            };
            p.observe_remote([(id, latest, second)]).unwrap();
            p.scheduler.check().unwrap();
            p.scheduler = Scheduler::restore(p.scheduler.snapshot()).unwrap();
            let recovery = plan(&mut p).persisted().pop().unwrap();
            assert_eq!(recovery.effects[0].action, Action::RecoverInstall(install));
            p.local.apply(issued.group.as_ref().unwrap()).unwrap();
            p.scheduler
                .complete(
                    recovery.id(),
                    &BTreeMap::from([(recovery.id(), Outcome::Installed(install.journal))]),
                )
                .unwrap();
            let cp = p.scheduler.entry(id).unwrap().checkpoint();
            assert_eq!(cp.base, row.remote);
            assert_eq!(cp.remote, latest);
            assert_eq!(cp.changed_root, (!second).then_some(3));
            let saved = file(2, 9);
            p.local = sync_core::namespace::Namespace::new(
                sync_core::namespace::Side::Local,
                [sync_core::Binding { id, file: saved }],
            )
            .unwrap();
            finish_hash(&mut p, saved);
            let next = plan(&mut p).persisted().pop().unwrap();
            match next.effects[0].action {
                Action::Install(i) if second => assert_eq!(i.output, Some(file(3, 9))),
                Action::Download(pull) if !second => assert_eq!(pull.target, latest),
                other => panic!("{other:?}"),
            }
        }
    }
}

#[test]
fn an_incremental_swap_is_atomic_and_stale_heads_do_not_reclaim_names() {
    let [(a, left), (b, right)] = [moved(1, 2), moved(2, 1)];
    let mut p = Planner::new([(a, left), (b, right)].map(|(id, row)| {
        (
            id,
            Observation {
                remote: row.base,
                ..row
            },
        )
    }))
    .unwrap();
    let original = p.clone();
    let first = (a, left.remote, true);
    let second = (b, right.remote, true);
    assert_eq!(
        p.observe_remote([first]),
        Err(Error::Path(PathError::DuplicatePath))
    );
    assert_eq!(p, original);
    assert_eq!(p.observe_remote([first, first]), Err(Error::DuplicateEntry));
    assert_eq!(p, original);
    let mut reversed = p.clone();
    p.observe_remote([first, second]).unwrap();
    reversed.observe_remote([second, first]).unwrap();
    assert_eq!(p.remote.owner(PathId(1)), Some(b));
    assert_eq!(p.remote.owner(PathId(2)), Some(a));
    p.observe_remote([(a, left.base, false)]).unwrap();
    assert_eq!(p, reversed);
    assert_eq!(plan(&mut p), plan(&mut reversed));
}

#[test]
fn placement_binds_the_copy_and_replay_checks_to_the_same_plan() {
    use sync_core::{incoming::Plan, planner::paths::Names};
    let names = Names {
        base: Some("a"),
        local: Some("b"),
        remote: "c",
        deleted: false,
    };
    let conflict = Plan::<()>::Conflict { merge: None };
    assert!(Planner::place(names, conflict, || None).is_none());
    let copy = || Some("copy".to_owned());
    let p = Planner::place(names, conflict, copy).unwrap();
    assert_eq!(p.paths.locks(p.copy.as_deref()), ["b", "a", "c", "copy"]);
    assert!(!p.align_before_copy(false, false));
    assert!(p.align_before_copy(true, false));
    let moved = Planner::place(
        Names {
            local: Some("c"),
            ..names
        },
        conflict,
        copy,
    )
    .unwrap();
    assert!(!moved.align_before_copy(true, false));
    assert!(moved.align_before_copy(true, true));
    let carry = Planner::place(
        Names {
            remote: "a",
            ..names
        },
        Plan::<()>::CarryEdit,
        || unreachable!(),
    )
    .unwrap();
    assert_eq!(carry.paths.install(), "b");
    assert!(!carry.probe_carried_edit(false));
    assert!(carry.probe_carried_edit(true));
}

#[path = "planner/index.rs"]
mod index;

#[path = "planner/push.rs"]
mod push;

#[path = "planner/pull.rs"]
mod pull;

#[path = "planner/recovery.rs"]
mod recovery;

#[path = "planner/control.rs"]
mod control;
