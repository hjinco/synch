use super::{
    execution::{Execution, Terminal},
    *,
};
use sync_simulation_host::replay::events::{Event, Status, Work};

fn short() -> Scenario {
    let mut s = Scenario::generate(7);
    s.timeline = None;
    s.scans.clear();
    s.rounds.clear();
    s.actions.clear();
    s
}

#[test]
fn execution_evidence_is_mandatory_only_for_new_traces() {
    let run = record(short());
    let mut json = serde_json::to_value(&run.trace).unwrap();
    let replay =
        |j: &serde_json::Value| serde_json::from_value::<Trace>(j.clone()).unwrap().replay();
    json["version"] = 999.into();
    assert!(serde_json::from_value::<Trace>(json.clone()).is_err());
    json["version"] = 99.into();
    assert_eq!(replay(&json).unwrap_err(), "unsupported replay version 99");
    json["version"] = 1.into();
    assert!(replay(&json).unwrap_err().contains("legacy"));
    json["version"] = VERSION.into();
    json.as_object_mut().unwrap().remove("execution");
    assert_eq!(replay(&json).unwrap_err(), "missing execution evidence");
    json.as_object_mut().unwrap().remove("version");
    assert_eq!(replay(&json).unwrap(), run.result.unwrap());
}

#[test]
fn replay_detects_missing_extra_reordered_and_changed_execution_events() {
    let run = record(short());
    run.result.unwrap();
    let original = run.trace;
    let events = &original.execution.as_ref().unwrap().events;
    let end = events.len();
    let at = events
        .iter()
        .position(|e| matches!(e, Event::Finished(_, Status::Complete)))
        .unwrap();
    for (change, step) in [(0, end - 1), (1, end), (2, 0), (3, at)] {
        let mut trace = original.clone();
        let events = &mut trace.execution.as_mut().unwrap().events;
        match change {
            0 => {
                events.pop();
            }
            1 => events.push(events[0]),
            2 => events.swap(0, 1),
            _ => {
                let Event::Finished(id, _) = events[step] else {
                    unreachable!()
                };
                events[step] = Event::Finished(id, Status::Dropped);
            }
        }
        assert_eq!(
            trace.replay().unwrap_err(),
            format!("replay diverged at execution event {step}")
        );
    }
}

#[test]
fn terminal_outcome_checks_content_identity_writes_and_typed_failures() {
    let mut run = record(short());
    let expected = run.trace.execution.as_ref().unwrap();
    let hidden = "private-vault-name-never-serialized";
    for change in 0..3 {
        let outcome = run.result.as_mut().unwrap();
        match change {
            0 => {
                outcome.writes.0 += 1;
            }
            1 => {
                outcome.writes.0 -= 1;
                outcome
                    .files
                    .insert(hidden.into(), b"private-note".to_vec());
            }
            _ => {
                outcome.files.remove(hidden);
                outcome.ids.insert(hidden.into(), "private-entry-id".into());
            }
        }
        let execution = Execution::new(expected.events.clone(), &run.result);
        let json = serde_json::to_string(&execution).unwrap();
        assert!(!json.contains("private-") && !json.contains("note.md"));
        assert_eq!(
            expected.verify(&execution).unwrap_err(),
            "replay diverged in terminal outcome"
        );
    }
    let Terminal::Converged { writes, .. } = &mut run.trace.execution.as_mut().unwrap().result
    else {
        panic!()
    };
    writes.1 += 1;
    assert_eq!(
        run.trace.replay().unwrap_err(),
        "replay diverged in terminal outcome"
    );
    let failed = |phase, cause| Execution::new(vec![], &Err(Failure { phase, cause }));
    let first = failed(
        Phase::Timeline,
        sync_simulation_host::Error::Http(hidden.into()),
    );
    assert!(!serde_json::to_string(&first).unwrap().contains(hidden));
    for other in [
        failed(
            Phase::Timeline,
            sync_simulation_host::Error::Http("another".into()),
        ),
        failed(
            Phase::Conflict,
            sync_simulation_host::Error::Http(hidden.into()),
        ),
        failed(Phase::Timeline, format!("HTTP error: {hidden}").into()),
    ] {
        assert!(first.verify(&other).is_err());
    }
}

#[test]
fn controlled_turns_keep_actual_worker_results_across_worlds_and_restarts() {
    let run = record(Scenario::generate_with_edits(7, true));
    let outcome = run.result.unwrap();
    let evidence = run.trace.execution.as_ref().unwrap();
    let events = &evidence.events;
    assert!(
        events
            .iter()
            .filter(|e| matches!(e, Event::World(_)))
            .count()
            > 1
    );
    assert!(events.iter().any(|e| matches!(e, Event::Restarted(_))));
    assert!(events.iter().any(|e| matches!(e, Event::Cancelled(_))));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Finished(_, Status::Dropped)))
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Finished(_, Status::Failed(_))))
    );
    assert!(events.iter().any(|e| matches!(e, Event::Commit { .. })));
    assert!(events.iter().any(|e| matches!(e, Event::Checkpoint { .. })));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Transaction { rows: Some(_), .. }))
    );
    assert!(events.iter().any(|e| matches!(
        e,
        Event::Queued {
            work: Work::Transfer(_),
            ..
        }
    )));
    assert!(events.iter().any(|e| matches!(e, Event::Retry { .. })));
    assert!(events.iter().any(|e| matches!(e, Event::Fire(_))));
    assert!(
        events
            .iter()
            .filter(|e| matches!(e, Event::Grant(_)))
            .count()
            > run.trace.decisions.len()
    );
    assert_eq!(run.trace.replay().unwrap(), outcome);
}
