mod support;
use support::*;
use sync_core::*;

const PEER: Head = Head {
    revision: 2,
    content: Some(C),
};
const NEXT: File = file(1, 4);
const TEXT: Policy = Policy {
    merge_text: true,
    conflict: ConflictPolicy::Copy,
};

fn remote(head: Head) -> Event {
    Event::Remote {
        entry: EntryId(1),
        head,
    }
}

fn receive(local: File, policy: Policy) -> Entry {
    let mut e = entry();
    send(&mut e, Event::Configure(policy));
    send(&mut e, remote(PEER));
    complete(&mut e, Outcome::Hashed(local));
    e
}

fn install(e: &Entry) -> Install {
    let Some(Action::Install(i)) = e.attempt() else {
        panic!("{e:?}")
    };
    i
}

#[test]
fn first_pull_requires_a_verified_vacancy_and_an_authenticated_download() {
    let mut e = Entry::synced(EntryId(1), Head::NEW).unwrap();
    send(&mut e, remote(PEER));
    complete(&mut e, Outcome::Failed);
    assert!(e.paused());
    send(&mut e, Event::Retry);
    complete(&mut e, Outcome::Missing);
    let token = e.active().unwrap().token;
    assert_eq!(
        e.step(Event::Completed(token, Outcome::Downloaded(B.digest))),
        Err(Error::WrongOutcome)
    );
    complete(&mut e, Outcome::Downloaded(C.digest));
    let i = install(&e);
    assert_eq!(i.pull.expected, None);
    assert_eq!(i.output, Some(C));
    complete(&mut e, Outcome::Installed(i.journal));
    complete(&mut e, Outcome::Hashed(C));
    assert!(e.settled());
}

#[test]
fn remote_echo_advances_only_after_local_verification() {
    let mut e = entry();
    assert_eq!(send(&mut e, remote(PEER)).unwrap().action, Action::Hash);
    assert_eq!(e.base(), START);
    assert_eq!(send(&mut e, remote(START)), None);
    assert_eq!(send(&mut e, remote(PEER)), None);
    assert_eq!(
        e.step(remote(Head {
            content: Some(A),
            ..PEER
        })),
        Err(Error::InvalidRevision)
    );
    complete(&mut e, Outcome::Hashed(C));
    assert!(e.settled());
}

#[test]
fn merges_rebase_the_actual_post_install_save() {
    for late in [false, true] {
        let mut e = receive(B, TEXT);
        assert_eq!(
            e.attempt(),
            Some(Action::Merge {
                base: START,
                pull: Pull {
                    expected: Some(B),
                    target: PEER
                }
            })
        );
        complete(&mut e, Outcome::Merged(NEXT.digest));
        let i = install(&e);
        assert_eq!(i.method, Method::Merged);
        if late {
            send(&mut e, Event::LocalChanged);
        }
        assert_eq!(e.base(), START);
        complete(&mut e, Outcome::Installed(i.journal));
        let disk = if late { A } else { NEXT };
        complete(&mut e, Outcome::Hashed(disk));
        let Some(Action::Seal(edit)) = e.attempt() else {
            panic!()
        };
        assert_eq!(edit.base, PEER);
        assert_eq!(edit.content, Some(disk));
    }
}

#[test]
fn a_failed_merge_defers_and_preserves_both_edits() {
    let mut e = receive(B, TEXT);
    complete(&mut e, Outcome::Failed);
    assert_eq!(e.base(), START);
    assert_eq!(e.remote(), PEER);
    assert!(e.paused());
    assert_eq!(e.draft().unwrap().local, Local::Verified(Some(B)));
    send(&mut e, Event::Retry);
    complete(&mut e, Outcome::Hashed(B));
    assert!(matches!(e.attempt(), Some(Action::Merge { .. })));
}

#[test]
fn competing_remote_or_local_change_invalidates_preparation() {
    for policy in [Policy::default(), TEXT] {
        for event in [
            Event::LocalChanged,
            remote(Head {
                revision: 3,
                content: Some(NEXT),
            }),
        ] {
            let mut e = receive(B, policy);
            let before = e.active().unwrap();
            assert_eq!(send(&mut e, event).unwrap().action, Action::Hash);
            let result = if policy.merge_text {
                Outcome::Merged(NEXT.digest)
            } else {
                Outcome::Downloaded(C.digest)
            };
            assert_eq!(send(&mut e, Event::Completed(before.token, result)), None);
            assert_eq!(e.attempt(), Some(Action::Hash));
            assert_eq!(e.base(), START);
        }
    }
}

#[test]
fn changing_policy_replans_before_dispatch_but_keeps_a_published_journal() {
    let mut e = receive(B, TEXT);
    let old = e.active().unwrap();
    let prefer = Policy {
        conflict: ConflictPolicy::PreferRemote,
        ..TEXT
    };
    send(&mut e, Event::Configure(prefer));
    send(
        &mut e,
        Event::Completed(old.token, Outcome::Conflict(C.digest)),
    );
    complete(&mut e, Outcome::Hashed(B));
    complete(&mut e, Outcome::Conflict(C.digest));
    let i = install(&e);
    assert_eq!(i.method, Method::Conflict(prefer.conflict));
    send(&mut e, Event::Configure(TEXT));
    complete(&mut e, Outcome::Failed);
    let (mut e, effect) = Entry::restore(e.id(), e.checkpoint()).unwrap().persisted();
    assert_eq!(effect.unwrap().action, Action::RecoverInstall(i));
    complete(&mut e, Outcome::Installed(i.journal));
    complete(&mut e, Outcome::Hashed(C));
    assert!(e.settled());
}

#[test]
fn a_failed_conditional_replace_rechecks_a_missed_edit_before_retrying() {
    let mut e = receive(A, Policy::default());
    complete(&mut e, Outcome::Downloaded(C.digest));
    assert_eq!(install(&e).method, Method::Replace);
    complete(&mut e, Outcome::NotApplied);
    complete(&mut e, Outcome::Hashed(B));
    complete(&mut e, Outcome::Downloaded(C.digest));
    assert_eq!(install(&e).method, Method::Conflict(ConflictPolicy::Copy));
}

#[test]
fn a_newer_head_survives_recovery_of_an_older_installation() {
    let mut e = receive(B, TEXT);
    complete(&mut e, Outcome::Conflict(C.digest));
    let first = install(&e);
    let next = Head {
        revision: 3,
        content: Some(NEXT),
    };
    send(&mut e, remote(next));
    let old_token = e.active().unwrap().token;
    send(&mut e, Event::Reopen);
    assert_eq!(
        send(
            &mut e,
            Event::Completed(old_token, Outcome::Installed(first.journal))
        ),
        None
    );
    complete(&mut e, Outcome::Installed(first.journal));
    assert_eq!(e.base(), PEER);
    assert_eq!(e.remote(), next);
    complete(&mut e, Outcome::Hashed(C));
    complete(&mut e, Outcome::Downloaded(NEXT.digest));
    let second = install(&e);
    assert_ne!(first.journal, second.journal);
    assert_eq!(second.method, Method::Replace);
}

#[test]
fn a_newer_head_survives_a_late_commit_receipt() {
    let mut e = entry();
    send(&mut e, Event::LocalChanged);
    complete(&mut e, Outcome::Hashed(B));
    complete(&mut e, Outcome::Sealed(Mutation(10)));
    complete(&mut e, Outcome::Uploaded);
    complete(&mut e, Outcome::Hashed(B));
    let latest = Head {
        revision: 3,
        ..PEER
    };
    send(&mut e, remote(latest));
    send(&mut e, Event::Reopen);
    complete(&mut e, Outcome::Accepted(Mutation(10)));
    assert_eq!(e.remote(), latest);
    assert_eq!(e.base().content, Some(B));
    complete(&mut e, Outcome::Hashed(NEXT));
    complete(&mut e, Outcome::Downloaded(C.digest));
    assert_eq!(install(&e).method, Method::Conflict(ConflictPolicy::Copy));
}

#[test]
fn missing_history_still_requires_staged_authenticated_remote_bytes() {
    let mut e = receive(B, TEXT);
    let token = e.active().unwrap().token;
    assert_eq!(
        e.step(Event::Completed(token, Outcome::Conflict(B.digest))),
        Err(Error::WrongOutcome)
    );
    complete(&mut e, Outcome::Conflict(C.digest));
    assert_eq!(install(&e).output, Some(C));
}

#[test]
fn a_partial_conflict_rechecks_the_original_and_deduplicates_only_the_same_source() {
    for disk in [B, NEXT] {
        let mut e = receive(B, TEXT);
        complete(&mut e, Outcome::Conflict(C.digest));
        let partial = install(&e);
        let (mut e, _) = Entry::restore(e.id(), e.checkpoint()).unwrap().persisted();
        complete(&mut e, Outcome::PreservedOnly(partial.journal));
        assert_eq!(e.base(), START);
        complete(&mut e, Outcome::Hashed(disk));
        complete(&mut e, Outcome::Conflict(C.digest));
        let retry = install(&e);
        assert_ne!(retry.journal, partial.journal);
        assert_eq!(retry.preservation().unwrap().source, disk);
        assert_eq!(retry.preservation() == partial.preservation(), disk == B);
        complete(&mut e, Outcome::Installed(retry.journal));
        complete(&mut e, Outcome::Hashed(C));
        assert!(e.settled());
    }
}
