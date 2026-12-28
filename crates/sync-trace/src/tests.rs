use crate::*;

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
    let mut recorder = Recorder::new(state);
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
    let mut recorder = Recorder::new(state);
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
    assert!(observer.files(1).is_none());
    observer.observe(HostEvent::Recover { count: 3 });
}

fn file_alias(record: &Record) -> (u64, Option<u64>) {
    let Event::Host(HostEvent::File { file, window, .. }) = record.event else {
        panic!()
    };
    (file, window)
}

#[test]
fn file_aliases_ignore_private_ids_and_keep_window_scope() {
    let record = |id| {
        let recorder = Recorder::new(State::default());
        let files = recorder.observer().files(7).unwrap();
        let first = files.window();
        let second = files.window();
        second.planned(EntryId(id), File::Fetch);
        first.planned(EntryId(id + 1), File::Seal);
        first.planned(
            EntryId(id),
            File::Publication(Publication::failure(Some("private"))),
        );
        recorder.finish()
    };
    let trace = record(900001);
    assert_eq!(trace, record(42));
    assert_eq!(
        trace.records.iter().map(file_alias).collect::<Vec<_>>(),
        [(1, Some(2)), (2, Some(1)), (1, Some(1))]
    );
    let json = serde_json::to_string(&trace).unwrap();
    assert!(!json.contains("private") && !json.contains("900001"));
}

#[test]
fn stale_file_handles_and_store_aliases_are_discarded() {
    let mut state = State::default();
    let mut recorder = Recorder::new(state);
    let observer = recorder.observer();
    let files = observer.files(1).unwrap();
    let id = EntryId(99);
    files.planned(id, File::Fetch);
    recorder.record(step(&mut state, Operation::Start).unwrap(), state);
    files.planned(id, File::Done);
    let fresh = observer.files(2).unwrap();
    fresh.planned(id, File::Install);
    state.store_epoch += 1;
    recorder.record(Event::ReplaceStore, state);
    fresh.planned(id, File::Done);
    observer.files(3).unwrap().planned(id, File::Fetch);
    let trace = recorder.finish();
    assert_eq!(trace.end, 5);
    assert_eq!(file_alias(&trace.records[2]), (1, None));
    assert_eq!(file_alias(&trace.records[4]), (5, None));
}

#[test]
fn alias_expires_only_after_last_reference_leaves_buffer() {
    let recorder = Recorder::new(State::default());
    let files = recorder.observer().files(1).unwrap();
    files.planned(EntryId(1), File::Fetch);
    files.planned(EntryId(2), File::Fetch);
    for _ in 0..MAX_RECORDS {
        files.planned(EntryId(1), File::Recheck);
    }
    files.planned(EntryId(2), File::Fetch);
    let trace = recorder.finish();
    assert_eq!(file_alias(&trace.records[0]), (1, None));
    assert_eq!(file_alias(trace.records.back().unwrap()), (trace.end, None));
}

#[test]
fn delay_round_trip_preserves_nonfinite_input_categories() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.1, f64::MAX] {
        let ms = Millis::from(value);
        let bytes = serde_json::to_vec(&ms).unwrap();
        assert_eq!(serde_json::from_slice::<Millis>(&bytes).unwrap(), ms);
    }
}
