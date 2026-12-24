mod support;
use support::*;
use sync_core::*;

fn success(effect: Effect, disk: File) -> Event {
    let result = match effect.action {
        Action::Hash | Action::Verify(_) => Outcome::Hashed(disk),
        Action::Seal(_) => Outcome::Sealed(Mutation(effect.token.sequence.into())),
        Action::Upload(_) => Outcome::Uploaded,
        Action::Commit(p) | Action::Resolve(p) => Outcome::Accepted(p.mutation),
        other => panic!("unexpected effect {other:?}"),
    };
    Event::Completed(effect.token, result)
}

fn edit_until(stage: usize) -> Entry {
    let mut state = entry();
    send(&mut state, Event::LocalChanged);
    for _ in 0..stage {
        let response = success(state.active().unwrap(), B);
        send(&mut state, response);
    }
    state
}

fn finish(state: &mut Entry, disk: File) {
    for _ in 0..12 {
        let Some(effect) = state.active() else { break };
        send(state, success(effect, disk));
    }
    assert!(state.settled());
    assert_eq!(state.base().content, Some(disk));
}

#[test]
fn autosave_and_duplicate_results_at_every_stage() {
    for stage in 0..=5 {
        let mut state = edit_until(stage);
        let previous = state.active().unwrap();
        send(&mut state, Event::LocalChanged);
        assert_eq!(state.draft().unwrap().local, Local::Unverified);
        let old_result = success(previous, B);
        send(&mut state, old_result);
        let after = state;
        assert_eq!(send(&mut state, old_result), None);
        assert_eq!(state, after);
        finish(&mut state, C);
        assert_eq!(state.base().revision, if stage >= 4 { 3 } else { 2 });
    }
}

#[test]
fn a_failed_attempt_can_only_be_resumed_explicitly() {
    for stage in 0..=5 {
        let mut state = edit_until(stage);
        let previous = state.active().unwrap();
        assert_eq!(complete(&mut state, Outcome::Failed), None);
        assert!(state.paused());
        assert!(!state.settled());
        assert_eq!(send(&mut state, success(previous, B)), None);
        let effect = send(&mut state, Event::Retry).unwrap();
        assert_ne!(effect.token, previous.token);
        match previous.action {
            Action::Commit(p) => assert_eq!(effect.action, Action::Resolve(p)),
            _ => assert_eq!(effect.action, Action::Hash),
        }
        finish(&mut state, C);
    }
}

#[test]
fn restart_on_either_side_of_the_write_ahead_barrier() {
    for stage in 0..=5 {
        let before = edit_until(stage);
        let response = success(before.active().unwrap(), B);
        let pending = before.step(response).unwrap();
        for record in [before.checkpoint(), pending.checkpoint()] {
            let (mut saved, recovery) = Entry::restore(before.id(), record).unwrap().persisted();
            let recovery = recovery.unwrap();
            assert!(recovery.token.sequence > record.sequence);
            if let Some(Action::Commit(p)) = record.attempt {
                assert_eq!(recovery.action, Action::Resolve(p));
            } else {
                assert_eq!(recovery.action, Action::Hash);
            }
            assert_eq!(send(&mut saved, response), None);
            finish(&mut saved, C);
        }
    }
}

#[test]
fn an_unreported_save_is_found_before_and_after_publication() {
    for stage in [3, 4] {
        let mut state = edit_until(stage);
        finish(&mut state, C);
        assert_eq!(state.base().revision, if stage == 3 { 2 } else { 3 });
    }
}

#[test]
fn undo_during_upload_reuses_the_staged_mutation() {
    let mut state = edit_until(2);
    let Some(Action::Upload(p)) = state.attempt() else {
        panic!()
    };
    send(&mut state, Event::LocalChanged);
    send(&mut state, Event::LocalChanged);
    complete(&mut state, Outcome::Uploaded);
    assert_eq!(
        complete(&mut state, Outcome::Hashed(B)).unwrap().action,
        Action::Commit(p)
    );
    finish(&mut state, B);
}

#[test]
fn ambiguous_receipt_keeps_its_identity_even_across_another_failure() {
    let mut state = edit_until(4);
    let Some(Action::Commit(p)) = state.attempt() else {
        panic!()
    };
    for _ in 0..3 {
        complete(&mut state, Outcome::Failed);
        send(&mut state, Event::LocalChanged);
        assert!(state.paused());
        assert_eq!(
            send(&mut state, Event::Reopen).unwrap().action,
            Action::Resolve(p)
        );
    }
    let token = state.active().unwrap().token;
    let wrong = Event::Completed(token, Outcome::Accepted(Mutation(987)));
    assert_eq!(state.step(wrong), Err(Error::WrongOutcome));
    complete(
        &mut state,
        Outcome::Rejected {
            mutation: p.mutation,
            head: START,
            same_root: true,
        },
    );
    finish(&mut state, C);
    assert_eq!(state.base().revision, 2);
}

#[test]
fn a_stale_rejection_prevents_an_upload_on_the_old_base() {
    let mut state = edit_until(4);
    let Some(Action::Commit(p)) = state.attempt() else {
        panic!()
    };
    let peer = Head {
        revision: 2,
        content: Some(C),
    };
    complete(
        &mut state,
        Outcome::Rejected {
            mutation: p.mutation,
            head: peer,
            same_root: false,
        },
    );
    complete(&mut state, Outcome::Hashed(B));
    assert_eq!(state.remote(), peer);
    assert_eq!(state.base(), START);
    assert!(!matches!(state.attempt(), Some(Action::Seal(_))));
    assert!(!state.settled());
}

#[test]
fn revision_bounds_and_wrong_events_are_checked_before_publication() {
    let mut state = Entry::synced(
        EntryId(2),
        Head {
            revision: MAX_REVISION,
            ..START
        },
    )
    .unwrap();
    let effect = send(&mut state, Event::LocalChanged).unwrap();
    assert_eq!(state.step(success(effect, B)), Err(Error::Exhausted));
    assert_eq!(
        state.step(Event::Completed(effect.token, Outcome::Uploaded)),
        Err(Error::WrongOutcome)
    );
    assert_eq!(
        state
            .step(Event::Completed(
                Token {
                    entry: EntryId(1),
                    ..effect.token
                },
                Outcome::Hashed(B)
            ))
            .unwrap()
            .persisted(),
        (state, None)
    );
    assert_eq!(
        Entry::synced(
            EntryId(1),
            Head {
                revision: 0,
                ..START
            }
        ),
        Err(Error::InvalidRevision)
    );
}

#[test]
fn replay_seeded_interleavings_and_settle_without_losing_a_save() {
    for seed in 1..=256_u64 {
        let mut random = seed;
        let mut state = entry();
        let mut disk = A;
        let mut trace = Vec::new();
        let mut delayed = None;
        for _ in 0..64 {
            random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
            let event = match (random >> 60, state.active()) {
                (0, _) => Event::Reopen,
                (1, _) if delayed.is_some() => delayed.take().unwrap(),
                (2, Some(e)) => Event::Completed(e.token, Outcome::Failed),
                (3..=5, _) => {
                    disk = file(1, random as u8);
                    Event::LocalChanged
                }
                (_, Some(e)) => {
                    let result = success(e, disk);
                    delayed = Some(result);
                    result
                }
                _ => Event::Retry,
            };
            let effect = send(&mut state, event);
            trace.push((event, state, effect));
        }
        let mut replay = entry();
        for (event, expected, effect) in trace {
            assert_eq!(send(&mut replay, event), effect, "seed={seed}");
            assert_eq!(replay, expected, "seed={seed}");
        }
        send(&mut replay, Event::Retry);
        finish(&mut replay, disk);
    }
}

#[test]
fn restore_rejects_a_misbound_or_inconsistent_journal() {
    let state = edit_until(4);
    let saved = state.checkpoint();
    for invalid in [
        Checkpoint {
            id: EntryId(2),
            ..saved
        },
        Checkpoint {
            sequence: 0,
            ..saved
        },
        Checkpoint {
            generation: 0,
            ..saved
        },
        Checkpoint {
            base: Head::NEW,
            ..saved
        },
        Checkpoint {
            local: Local::Verified(Some(C)),
            ..saved
        },
    ] {
        assert_eq!(Entry::restore(state.id(), invalid), Err(Error::Invariant));
    }
}

#[test]
fn the_same_winner_delivered_by_rejection_or_watch_has_one_resolution() {
    for same_root in [true, false] {
        for recovering in [false, true] {
            let mut state = edit_until(4);
            if recovering {
                send(&mut state, Event::Reopen);
            }
            let Some(Action::Commit(p) | Action::Resolve(p)) = state.attempt() else {
                panic!()
            };
            let head = Head {
                revision: 2,
                content: Some(file(2, 1)),
            };
            let watch = Event::Remote {
                entry: state.id(),
                head,
                same_root,
            };
            let rejected = Event::Completed(
                state.active().unwrap().token,
                Outcome::Rejected {
                    mutation: p.mutation,
                    head,
                    same_root,
                },
            );
            let receive = |events: [Event; 2]| {
                let mut next = state;
                for event in events {
                    send(&mut next, event);
                }
                complete(&mut next, Outcome::Hashed(B));
                next
            };
            let from_watch = receive([watch, rejected]);
            let from_receipt = receive([rejected, watch]);
            assert_eq!(from_watch, from_receipt);
            match from_watch.attempt().unwrap() {
                Action::Install(i) if same_root => {
                    assert_eq!(i.method, Method::Move);
                    assert_eq!(i.output, Some(file(2, 2)));
                }
                Action::Download(pull) if !same_root => assert_eq!(pull.target, head),
                other => panic!("{other:?}"),
            }
        }
    }
}
