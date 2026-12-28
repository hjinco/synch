use super::*;
use crate::{
    Recorder, Scope, State,
    evidence::Subject,
    fixture::{audit, segment, transaction},
};

fn fixture(events: impl FnOnce(&Scope)) -> Segment {
    let recorder = Recorder::new(State::default());
    events(&recorder.observer().scope());
    let mut s = segment(recorder.finish(), 1, 1, 1);
    s.manifest.client = [1; 3];
    Segment::decode(&s.encode().unwrap()).unwrap()
}

fn draft() -> Subject<'static> {
    Subject::file("file").with_edit("initial")
}
fn submission() -> Subject<'static> {
    Subject::file("file").with_submission("request")
}
fn retire(scope: &Scope, outcome: ResultKind) -> u64 {
    transaction(scope, submission(), Subject::file("file"), true, outcome)
}

fn send(scope: &Scope, request: Subject<'_>, reply: Reply) {
    scope.note(
        Subject {
            edit: draft().edit,
            ..request
        },
        || Detail::Push(Push::Journal(push::Journal::Committed)),
    );
    scope.note(request, || Detail::Push(Push::Dispatch { batch: false }));
    scope.note(request, || Detail::Push(Push::Response(reply)));
}

#[test]
fn ambiguous_receipts_need_actual_durable_retirement_not_a_proposed_write() {
    for outcome in [
        ResultKind::Applied,
        ResultKind::Declined,
        ResultKind::Unknown,
    ] {
        let mut seq = 0;
        let s = fixture(|scope| {
            send(scope, submission(), Reply::Unobserved);
            seq = retire(scope, outcome);
        });
        let mut first = s.clone();
        first.closed = false;
        first.trace.records.truncate(4);
        first.trace.end = 4;
        let mut next = s.clone();
        next.trace.dropped = 4;
        next.trace.records.drain(..4);
        let report = audit(&[first.clone(), next.clone()]);
        let finding = &report.0[&AmbiguousCommit];
        if outcome == ResultKind::Applied {
            let proof = finding.first.as_ref().unwrap();
            assert_eq!(proof.sequence, seq);
            assert_eq!(proof.possible_cause, Some(2));
            assert_eq!(proof.related, [1, 3]);
            first.trace.records.truncate(2);
            first.trace.end = 2;
            let gap = audit(&[first, next]);
            assert!(!gap.violated());
            assert_eq!(gap.0[&AmbiguousCommit].status, Status::Inconclusive);
        } else {
            assert!(!report.violated());
            assert_eq!(finding.status, Status::Inconclusive);
        }
    }
}

#[test]
fn retrying_a_receipt_and_publishing_a_second_mutation_are_distinct() {
    for different in [false, true] {
        let segment = fixture(|scope| {
            send(scope, submission(), Reply::Accepted);
            let next = if different {
                submission().with_submission("another")
            } else {
                submission()
            };
            send(scope, next, Reply::Accepted);
            send(scope, next, Reply::Accepted);
        });
        let report = audit(&[segment]);
        assert_eq!(report.violated(), different);
        if different {
            assert_eq!(
                report.0[&DuplicatePublication]
                    .first
                    .as_ref()
                    .unwrap()
                    .sequence,
                6
            );
        }
    }
}

#[test]
fn a_late_ack_must_commit_the_edit_it_observed() {
    for keep in [false, true] {
        let s = fixture(|scope| {
            send(scope, submission(), Reply::Accepted);
            let ack = scope.note(submission(), || Detail::Push(Push::Acknowledging));
            let newer = draft().with_edit("later");
            scope.note(newer.because(ack), || Detail::Push(Push::NextEdit));
            transaction(
                scope,
                submission(),
                if keep { newer } else { Subject::file("file") },
                true,
                ResultKind::Applied,
            );
        });
        let report = audit(&[s]);
        assert_eq!(report.violated(), !keep);
        assert_eq!(report.0[&StaleResult].checked, 1);
    }
}

#[test]
fn retiring_an_unprotected_draft_requires_a_witnessed_write() {
    for written in [
        ResultKind::Applied,
        ResultKind::Unknown,
        ResultKind::Declined,
    ] {
        let s = fixture(|scope| {
            scope.note(draft(), || {
                Detail::Pull(Pull::Preserve {
                    already_saved: false,
                })
            });
            let id = scope.note(draft(), || Detail::Effect(Effect::Write(Method::Replace)));
            scope.note(Subject::default().because(id), || {
                Detail::Effect(Effect::Written(written))
            });
            transaction(
                scope,
                draft(),
                Subject::file("file"),
                true,
                ResultKind::Applied,
            );
        });
        assert_eq!(audit(&[s]).violated(), written == ResultKind::Applied);
    }
}

#[test]
fn repeated_recovery_is_advisory_and_new_input_breaks_the_sequence() {
    for interrupted in [false, true] {
        let s = fixture(|scope| {
            for i in 0..3 {
                if i == 2 && interrupted {
                    scope.local(
                        Subject::default(),
                        Local::Received(crate::evidence::Change::Modify),
                    );
                }
                scope.note(submission(), || {
                    Detail::Push(Push::Recover {
                        retained: true,
                        push: false,
                        upload: true,
                        result: push::Recovery::Retry,
                    })
                });
            }
        });
        let report = audit(&[s]);
        assert!(!report.violated());
        assert_eq!(
            report.0[&RecoveryProgress].status == Status::Warning,
            !interrupted
        );
    }
}

#[test]
fn completion_checks_the_recorded_gate_independently() {
    let mut segment = fixture(|_| {});
    let state = State::default();
    let recorder = Recorder::new(state);
    recorder.record(
        Event::Complete {
            gates: crate::Gates {
                retry: true,
                ..Default::default()
            },
            complete: true,
        },
        state,
    );
    segment.trace = recorder.finish();
    assert_eq!(audit(&[segment]).0[&Completion].status, Status::Violation);
}

#[test]
fn a_declined_ack_cannot_bind_an_edit_to_a_later_success() {
    for result in [ResultKind::Declined, ResultKind::Unknown] {
        let segment = fixture(|scope| {
            send(scope, submission(), Reply::Accepted);
            let intent = scope.note(submission(), || Detail::Push(Push::Acknowledging));
            scope.note(draft().because(intent), || Detail::Push(Push::NextEdit));
            transaction(scope, submission(), draft(), true, result);
            scope.note(Subject::default().because(intent), || {
                Detail::Push(Push::AckUnknown)
            });
            scope.note(submission(), || Detail::Push(Push::Acknowledging));
            retire(scope, ResultKind::Applied);
        });
        assert!(!audit(&[segment]).violated());
    }
}

#[test]
fn a_retry_keeps_the_original_ambiguous_dispatch_and_only_positive_proof_resolves_it() {
    for observed in [
        None,
        Some(push::History::Missing),
        Some(push::History::Exact),
    ] {
        let segment = fixture(|scope| {
            send(scope, submission(), Reply::Unobserved);
            if let Some(history) = observed {
                scope.note(submission(), || {
                    Detail::Push(Push::History {
                        observed: Some(history),
                        confirmed: Some(history == push::History::Exact),
                    })
                });
            } else {
                scope.note(submission(), || {
                    Detail::Push(Push::Dispatch { batch: true })
                });
                scope.note(submission(), || {
                    Detail::Push(Push::Response(Reply::Accepted))
                });
            }
            retire(scope, ResultKind::Applied);
        });
        let report = audit(&[segment]);
        assert_eq!(
            report.0[&AmbiguousCommit].status,
            if observed == Some(push::History::Missing) {
                Status::Violation
            } else {
                Status::Checked
            }
        );
    }
}

#[test]
fn a_reopened_request_keeps_its_logical_identity_until_a_different_edit() {
    for changed in [true, false] {
        let segment = fixture(|scope| {
            send(scope, submission(), Reply::Accepted);
            let reopened = submission().with_edit("queued-again");
            scope.note(reopened, || {
                Detail::Push(Push::Reopened { submitted: true })
            });
            let later = Subject::file("file").with_submission("retry");
            let draft = Subject {
                edit: if changed {
                    Some("newer")
                } else {
                    reopened.edit
                },
                ..later
            };
            scope.note(draft, || {
                Detail::Push(Push::Journal(push::Journal::Committed))
            });
            scope.note(later, || Detail::Push(Push::Dispatch { batch: false }));
            scope.note(later, || Detail::Push(Push::Response(Reply::Accepted)));
        });
        assert_eq!(audit(&[segment]).violated(), !changed);
    }
}

#[test]
fn completion_with_a_committed_draft_needs_an_applicable_exclusion() {
    use crate::evidence::{Write, push::Selection};
    for selection in [None, Some(Selection::Skipped), Some(Selection::Excluded)] {
        let mut segment = fixture(|_| {});
        let recorder = Recorder::new(State::default());
        let scope = recorder.observer().scope();
        let batch = scope.local(Subject::default(), Local::Batch { scan: false });
        scope.local(
            draft().because(batch),
            Local::Write {
                scan: false,
                change: Write::QueueUpsert,
            },
        );
        scope.local(Subject::default().because(batch), Local::Committed);
        if let Some(result) = selection {
            scope.note(draft(), || {
                Detail::Push(Push::Selection {
                    result,
                    submitted: false,
                    upload: true,
                    deleted: false,
                })
            });
        }
        recorder.record(
            Event::Complete {
                gates: Default::default(),
                complete: true,
            },
            State::default(),
        );
        segment.trace = recorder.finish();
        assert_eq!(
            audit(&[segment]).0[&Completion].status,
            if selection == Some(Selection::Excluded) {
                Status::Checked
            } else {
                Status::Inconclusive
            }
        );
    }
}

#[test]
fn an_expired_retry_rejection_cannot_settle_the_original_dispatch() {
    for (retained, accepted, violation) in [
        (false, false, true),
        (true, false, false),
        (false, true, false),
    ] {
        let s = fixture(|scope| {
            send(scope, submission(), Reply::Unobserved);
            scope.note(submission(), || {
                Detail::Push(Push::Recover {
                    retained: true,
                    push: true,
                    upload: true,
                    result: push::Recovery::Retry,
                })
            });
            if accepted {
                scope.note(submission(), || Detail::Push(Push::ExactEcho));
            }
            scope.note(submission(), || {
                Detail::Push(Push::Dispatch { batch: false })
            });
            scope.note(submission(), || {
                Detail::Push(Push::Rejected(push::Rejection::Stale))
            });
            scope.note(submission(), || {
                Detail::Push(Push::ReceiptWindow {
                    at: push::CheckAt::AfterReject,
                    retained,
                })
            });
            retire(scope, ResultKind::Applied);
        });
        let report = audit(&[s]);
        assert_eq!(report.violated(), violation);
        if violation {
            assert_eq!(report.0[&RecoveryProgress].checked, 0);
        }
    }
}
