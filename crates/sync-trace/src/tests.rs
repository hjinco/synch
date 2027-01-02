use crate::*;

#[test]
fn existing_failure_tags_survive_the_addition_of_transfer_changes() {
    assert_eq!(
        postcard::from_bytes::<Failure>(&[7, 2]).unwrap(),
        Failure::Dependencies(2)
    );
    assert_eq!(
        postcard::from_bytes::<Failure>(&[8]).unwrap(),
        Failure::CommitRejected
    );
}

fn step(state: &mut State, op: Operation) -> Option<Event> {
    match op {
        Operation::Start => {
            let accepted = state.control.connection == Connection::Stopped;
            if accepted {
                state.control.connection = Connection::Starting;
                state.control.generation += 1;
            }
            Some(Event::Start { accepted })
        }
        Operation::Stop => {
            state.control.connection = Connection::Stopped;
            Some(Event::Stop)
        }
        _ => None,
    }
}

fn sample() -> Trace {
    let mut state = State::default();
    let recorder = Recorder::new(state);
    recorder.record(step(&mut state, Operation::Start).unwrap(), state);
    recorder.observer().observe(HostEvent::Fire {
        timer: Timer::Poll,
        registration: 3,
        outcome: Fire::Superseded,
    });
    recorder.record(step(&mut state, Operation::Stop).unwrap(), state);
    recorder.finish()
}

#[test]
fn deterministic_json_and_replay() {
    let bytes = serde_json::to_vec(&sample()).unwrap();
    assert_eq!(bytes, serde_json::to_vec(&sample()).unwrap());
    let trace: Trace = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        trace.replay(step),
        Ok(Summary {
            decisions: 2,
            observations: 1,
            dropped: 0
        })
    );
    assert_eq!(trace.validate(), trace.replay(step));
}

#[test]
fn replay_checks_output_and_state_independently() {
    for corrupt_output in [true, false] {
        let mut trace = sample();
        if corrupt_output {
            trace.records[0].event = Event::Start { accepted: false };
        } else {
            trace.records[0].after.control.generation = 42;
        }
        let mut calls = 0;
        let result = trace.replay(|state, op| {
            calls += 1;
            step(state, op)
        });
        assert_eq!(calls, 1);
        assert!(matches!(result, Err(Divergence::Decision { expected, .. }) if expected.seq == 1));
    }
    assert_eq!(
        sample().replay(|_, _| None),
        Err(Divergence::InvalidInput { seq: 1 })
    );
}

#[test]
fn observations_cannot_advance_state() {
    let mut trace = sample();
    trace.records[1].after.store_epoch += 1;
    assert!(
        matches!(trace.validate(), Err(Divergence::Decision {expected,..}) if expected.seq == 2)
    );
}

#[test]
fn malformed_traces_are_rejected() {
    let mut trace = sample();
    trace.version += 1;
    assert_eq!(trace.validate(), Err(Divergence::Version(VERSION + 1)));
    let mut trace = sample();
    trace.records.pop_back();
    assert_eq!(
        trace.validate(),
        Err(Divergence::Sequence {
            expected: 3,
            actual: None
        })
    );
    trace.end = 1;
    assert_eq!(
        trace.validate(),
        Err(Divergence::Sequence {
            expected: 2,
            actual: Some(2)
        })
    );
    trace.records.swap(0, 1);
    assert_eq!(
        trace.validate(),
        Err(Divergence::Sequence {
            expected: 1,
            actual: Some(2)
        })
    );
    trace.dropped = u64::MAX;
    trace.end = u64::MAX;
    assert_eq!(trace.validate(), Err(Divergence::InvalidCheckpoint));
    let mut json = serde_json::to_value(sample()).unwrap();
    json["records"][0]["event"]["start"]["path"] = "secret".into();
    assert!(serde_json::from_value::<Trace>(json).is_err());
}

#[test]
fn eviction_advances_replay_checkpoint() {
    let mut state = State::default();
    let recorder = Recorder::new(state);
    for i in 0..MAX_RECORDS + 3 {
        let op = if i % 2 == 0 {
            Operation::Start
        } else {
            Operation::Stop
        };
        recorder.record(step(&mut state, op).unwrap(), state);
    }
    let trace = recorder.finish();
    assert_eq!(trace.records.len(), MAX_RECORDS);
    assert_eq!(trace.initial.control.generation, 2);
    assert_eq!(trace.initial.control.connection, Connection::Starting);
    assert_eq!(trace.replay(step).unwrap().dropped, 3);
}

#[test]
fn observers_do_not_keep_history_alive() {
    assert!(!Observer::default().is_enabled());
    let recorder = Recorder::new(State::default());
    let observer = recorder.observer();
    assert!(observer.is_enabled());
    let snapshot = recorder.snapshot();
    observer.observe(HostEvent::Recover { count: 2 });
    assert!(snapshot.records.is_empty());
    assert_eq!(recorder.finish().end, 1);
    assert!(!observer.is_enabled());
    assert!(!observer.scope().enabled());
    observer.observe(HostEvent::Recover { count: 3 });
}

#[test]
fn window_causes_and_file_aliases_survive_checkpoint_eviction_without_private_ids() {
    use evidence::{Detail, Subject, push::Window};
    let record = |name: &str| {
        let recorder = Recorder::new(State::default());
        let scope = recorder.observer().scope();
        let start = || {
            scope.note(Subject::default(), || {
                Detail::Window(Window::Start { upload: true })
            })
        };
        let first = start();
        let second = start();
        let join = |cause| {
            scope.note(Subject::file(name).because(cause), || {
                Detail::Window(Window::Complete { delivery: 1 })
            })
        };
        join(second);
        for _ in 0..MAX_RECORDS {
            join(first);
        }
        join(second);
        recorder.finish()
    };
    let trace = record("private-file-key");
    assert_eq!(trace, record("another"));
    let aliases = |r: &Record| match r.event {
        Event::Host(HostEvent::Evidence(e)) => (e.file, e.cause),
        _ => panic!(),
    };
    assert!(trace.dropped >= 3);
    assert_eq!(aliases(&trace.records[0]), (Some(3), Some(1)));
    assert_eq!(aliases(trace.records.back().unwrap()), (Some(3), Some(2)));
    let bytes = fixture::segment(trace, 1, 1, 1).encode().unwrap();
    assert!(!bytes.windows(16).any(|w| w == b"private-file-key"));
}

#[test]
fn delay_round_trip_preserves_nonfinite_input_categories() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.1, f64::MAX] {
        let ms = Millis::from(value);
        let bytes = serde_json::to_vec(&ms).unwrap();
        assert_eq!(serde_json::from_slice::<Millis>(&bytes).unwrap(), ms);
    }
}

mod archive_tests {
    use super::*;
    use crate::archive::*;

    fn fixture() -> Segment {
        let mut state = State {
            store_epoch: (1 << 54) + 37,
            ..State::default()
        };
        let recorder = Recorder::new(state);
        recorder.record(step(&mut state, Operation::Start).unwrap(), state);
        let observer = recorder.observer();
        observer.observe(HostEvent::Arm {
            registration: u64::MAX - 1,
            timer: Timer::Push,
            delay_ms: f64::INFINITY.into(),
        });
        // Preserve the original file record representation in the cross-host fixture.
        for command in [
            File::ReplayUpload,
            File::Publication(Publication::failure(Some("secret-server-error"))),
        ] {
            observer.observe(HostEvent::File {
                activity: 2,
                window: None,
                file: 3,
                command,
            });
        }
        let mut s = crate::fixture::segment(recorder.finish(), 1, u64::MAX, 1);
        s.closed = false;
        s
    }

    #[test]
    fn alias_roles_are_independent_and_scoped_to_existing_store_history() {
        use evidence::{Local, Subject};
        let mut state = State::default();
        let recorder = Recorder::new(state);
        let old = recorder.observer().scope();
        let name = "not-a-public-name";
        let cause = old.local(Subject::path(name), Local::Read);
        old.local(Subject::file(name).at(name).because(cause), Local::Read);
        state.store_epoch += 1;
        recorder.record(Event::ReplaceStore, state);
        assert!(!old.enabled());
        assert_eq!(old.local(Subject::path(name), Local::Read), None);
        recorder
            .observer()
            .scope()
            .local(Subject::path(name), Local::Read);
        let mut s = fixture();
        s.trace = recorder.finish();
        let Event::Host(HostEvent::Evidence(e)) = s.trace.records[1].event else {
            panic!()
        };
        assert_eq!((e.cause, e.path, e.file), (Some(1), Some(1), Some(2)));
        let bytes = s.encode().unwrap();
        assert!(!bytes.windows(name.len()).any(|w| w == name.as_bytes()));
        let illegal = |index: usize, update: fn(&mut evidence::Evidence)| {
            let mut broken = s.clone();
            let Event::Host(HostEvent::Evidence(e)) = &mut broken.trace.records[index].event else {
                panic!()
            };
            update(e);
            assert_eq!(broken.encode(), Err(Error::Invalid));
        };
        illegal(0, |e| e.cause = Some(1));
        illegal(1, |e| e.file = Some(1));
        illegal(1, |e| e.cause = Some(5));
        illegal(3, |e| e.path = Some(1));
        illegal(3, |e| e.path = Some(0));
        illegal(3, |e| e.cause = Some(3));
        let mut kept = s.clone();
        kept.trace.records.pop_front();
        kept.trace.dropped = 1;
        kept.encode().unwrap();
        if let Event::Host(HostEvent::Evidence(e)) = &mut kept.trace.records[0].event {
            e.file = Some(1);
        }
        // Missing history can explain this reference only until supplied.
        let mut archive = Archive::default();
        s.trace.records.truncate(1);
        s.trace.end = 1;
        archive.append(&s.encode().unwrap(), true).unwrap();
        archive.append(&kept.encode().unwrap(), true).unwrap();
        assert_eq!(archive.finish(), Err(Error::Invalid));
    }

    #[test]
    fn alias_overflow_marks_identity_loss_without_disabling_recording() {
        use evidence::{Local, Subject};
        let recorder = Recorder::new(State::default());
        let observer = recorder.observer().scope();
        for i in 0..70 {
            observer.local(Subject::path(&format!("{i:04000}")), Local::Read);
        }
        observer.local(Subject::path(&"a".repeat(4097)), Local::Read);
        let trace = recorder.finish();
        assert_eq!(trace.end, 71);
        assert!(
            trace
                .records
                .iter()
                .filter(|r| matches!(r.event,Event::Host(HostEvent::Evidence(e)) if e.aliases_lost))
                .count()
                >= 3
        );
        assert!(
            matches!(trace.records.back().unwrap().event,Event::Host(HostEvent::Evidence(e)) if e.aliases_lost && e.path.is_none())
        );
        assert!(observer.local(Subject::default(), Local::Read).is_none());
    }

    #[test]
    #[cfg(target_pointer_width = "64")]
    fn nested_cycle_indices_must_fit_wasm() {
        use crate::evidence::{Detail, Subject, pull::Pull};
        for to in [0, u32::MAX as usize + 1] {
            let recorder = Recorder::new(State::default());
            recorder.observer().scope().note(Subject::default(), || {
                Detail::Pull(Pull::Exchange {
                    originals: [1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                    observed: [0; 12],
                    journaled: true,
                    index: 0,
                    steps: Some(1),
                    result: Some(File::Restore { captured: 1, to }),
                })
            });
            let s = Segment {
                trace: recorder.finish(),
                ..fixture()
            };
            assert_eq!(s.encode().is_ok(), to == 0);
        }
    }

    #[test]
    fn portable_limits_and_reference_integrity() {
        let invalid = |change: fn(&mut Trace)| {
            let mut s = fixture();
            change(&mut s.trace);
            assert!(s.encode().is_err());
        };
        invalid(|t| t.initial.control.turns.priority = MAX_PRIORITY + 1);
        invalid(|t| t.initial.control.generation = u64::MAX);
        invalid(|t| t.initial.control.last_delivery = u64::MAX);
        invalid(|t| {
            t.initial.control.last_delivery = 1;
            t.initial.control.issued = Some(TurnWorker::Pull);
        });
        invalid(|t| t.initial.control.connection = Connection::Live);
        invalid(|t| {
            t.records[0].event = Event::Requeue {
                reason: Requeue::Explicit,
                priority: Some(MAX_PRIORITY + 1),
            }
        });
        invalid(|t| {
            t.records[0].event = Event::Failed {
                delivery: None,
                kind: Failure::Dependencies(usize::MAX),
                action: FailureAction::Stale,
            }
        });
        invalid(|t| {
            t.records[0].event = Event::Observe {
                input: Input::Saved {
                    matching_slot: Some(0),
                },
                reaction: Reaction {
                    interrupt_push: false,
                    command: Command::Wait,
                },
            }
        });
        invalid(|t| {
            if let Event::Host(HostEvent::File { file, .. }) = &mut t.records[3].event {
                *file = 1;
            }
        });
        invalid(|t| {
            if let Event::Host(HostEvent::File {
                command, window, ..
            }) = &mut t.records[3].event
            {
                *window = Some(1);
                *command = File::Complete { delivery: 0 };
            }
        });
    }

    #[test]
    fn aliases_cannot_point_to_unrelated_events_in_previous_chunks() {
        let mut first = fixture();
        let mut second = first.clone();
        first.trace.records.truncate(3);
        first.trace.end = 3;
        second.trace.records.drain(..3);
        second.trace.dropped = 3;
        second.trace.initial = first.trace.records[2].after;
        let mut archive = Archive::default();
        archive.append(&first.encode().unwrap(), true).unwrap();
        if let Event::Host(HostEvent::File { file, .. }) = &mut second.trace.records[0].event {
            *file = 1;
        }
        archive.append(&second.encode().unwrap(), true).unwrap();
        assert_eq!(archive.finish(), Err(Error::Invalid));
    }

    #[test]
    fn replay_budget_accounts_for_many_small_priority_deltas() {
        let mut segment = fixture();
        let mut state = segment.trace.records[0].after;
        let recorder = Recorder::new(state);
        state.control.turns.priority = MAX_PRIORITY;
        for _ in 0..250 {
            recorder.record(
                Event::Requeue {
                    reason: Requeue::Explicit,
                    priority: Some(MAX_PRIORITY),
                },
                state,
            );
        }
        segment.trace = recorder.finish();
        let mut archive = Archive::default();
        for id in [1, 2] {
            segment.manifest.session = [id; 16];
            archive.append(&segment.encode().unwrap(), true).unwrap();
        }
        assert_eq!(archive.finish(), Err(Error::Limit));
    }

    #[test]
    fn streaming_arms_only_with_data_and_closes_without_an_extra_decision() {
        use std::{
            future::Future,
            task::{Context, Poll, Waker},
        };
        let poll = |stream: &Stream| {
            let mut cx = Context::from_waker(Waker::noop());
            std::pin::pin!(stream.signal()).as_mut().poll(&mut cx)
        };
        let manifest = fixture().manifest;
        let mut state = State::default();
        let recorder = Recorder::new(state);
        let observer = recorder.observer();
        let stream = observer.stream(manifest).unwrap();
        assert!(observer.stream(manifest).is_none());
        assert_eq!(poll(&stream), Poll::Pending);
        recorder.record(step(&mut state, Operation::Start).unwrap(), state);
        assert_eq!(poll(&stream), Poll::Ready(Signal::Dirty));
        observer.observe(HostEvent::Recover { count: 12 });
        assert_eq!(poll(&stream), Poll::Pending);
        stream.seal();
        assert_eq!(poll(&stream), Poll::Ready(Signal::Ready));
        let bytes = stream.take().unwrap();
        let expected = Segment {
            manifest,
            trace: recorder.snapshot(),
            closed: false,
        };
        assert_eq!(expected.encode().unwrap(), bytes);
        assert_eq!(poll(&stream), Poll::Pending);
        recorder.record(
            Event::Failed {
                delivery: None,
                kind: Failure::Other,
                action: FailureAction::Stale,
            },
            state,
        );
        assert_eq!(poll(&stream), Poll::Ready(Signal::Ready));
        let mut archive = Archive::default();
        archive.append(&bytes, true).unwrap();
        archive.append(&stream.take().unwrap(), true).unwrap();
        drop(recorder);
        assert_eq!(poll(&stream), Poll::Ready(Signal::Ready));
        let close = stream.take().unwrap();
        assert!(Segment::decode(&close).unwrap().closed);
        archive.append(&close, true).unwrap();
        assert!(archive.finish().is_ok());
        assert_eq!(poll(&stream), Poll::Ready(Signal::Closed));
        assert!(observer.stream(manifest).is_none());
        assert!(!stream.dropped());
    }

    #[test]
    fn blocked_writer_discards_old_whole_frames_and_resumes_at_a_checkpoint() {
        let manifest = fixture().manifest;
        let mut state = State::default();
        let recorder = Recorder::new(state);
        let stream = recorder.observer().stream(manifest).unwrap();
        for i in 0..(MAX_RECORDS * 20) {
            let op = if i % 2 == 0 {
                Operation::Start
            } else {
                Operation::Stop
            };
            recorder.record(step(&mut state, op).unwrap(), state);
        }
        drop(recorder);
        assert!(stream.dropped());
        let mut archive = Archive::default();
        let mut count = 0;
        let mut end = None;
        while let Some(bytes) = stream.take() {
            assert!(bytes.len() <= CHUNK_BYTES);
            let segment = Segment::decode(&bytes).unwrap();
            assert!(segment.trace.dropped > 0);
            if let Some(previous) = end {
                assert_eq!(previous, segment.trace.dropped);
            }
            segment.trace.replay(step).unwrap();
            end = Some(segment.trace.end);
            count += 1;
            archive.append(&bytes, true).unwrap();
        }
        assert!((1..=12).contains(&count));
        assert_eq!(end, Some((MAX_RECORDS * 20) as u64));
        assert!(archive.finish().is_ok());
    }

    #[test]
    fn cross_host_fixture() {
        let segment = fixture();
        let bytes = segment.encode().unwrap();
        let expected: Vec<u8> = serde_json::from_str(include_str!("fixture.json")).unwrap();
        assert_eq!(bytes, expected);
        assert_eq!(Segment::decode(&bytes), Ok(segment));
        assert!(!bytes.windows(19).any(|w| w == b"secret-server-error"));
    }

    #[test]
    fn archive_rejects_damaged_input_before_replay() {
        let segment = fixture().encode().unwrap();
        let mut archive = Archive::default();
        archive.append(&segment, true).unwrap();
        let bytes = archive.finish().unwrap();
        let mut seen = Vec::new();
        visit(&bytes, |s, d| seen.push((s, d))).unwrap();
        assert_eq!(seen, [(fixture(), true)]);
        let reject = |bytes: &[u8]| {
            assert!(visit(bytes, |_, _| panic!("invalid segment observed")).is_err())
        };
        for i in 0..bytes.len() {
            reject(&bytes[..i]);
        }
        let mut damaged = bytes.clone();
        damaged.push(0);
        reject(&damaged);
        for index in [0, 8, 12, 16, 17, 21] {
            let mut damaged = bytes.clone();
            damaged[index] = 254;
            reject(&damaged);
        }
        assert_eq!(
            Segment::decode(&vec![0; CHUNK_BYTES + 1]),
            Err(Error::Limit)
        );
    }

    #[test]
    fn gaps_require_a_checkpoint_and_closed_sessions_cannot_resume() {
        let first = fixture();
        let mut next = first.clone();
        next.trace.initial = first.trace.records.back().unwrap().after;
        next.trace.records.clear();
        next.trace.dropped = next.trace.end;
        next.closed = true;
        let combine = |a: &Segment, b: &Segment| {
            let mut archive = Archive::default();
            archive.append(&a.encode().unwrap(), true).unwrap();
            archive.append(&b.encode().unwrap(), true).unwrap();
            archive.finish()
        };
        assert!(combine(&first, &next).is_ok());
        assert_eq!(combine(&first, &first), Err(Error::Discontinuity));
        assert_eq!(combine(&next, &next), Err(Error::Discontinuity));
        next.trace.initial.store_epoch += 1;
        assert_eq!(combine(&first, &next), Err(Error::Discontinuity));
        next.trace.dropped += 3;
        next.trace.end += 3;
        assert!(combine(&first, &next).is_ok());
    }
}
