use super::{
    execution::{Execution, Terminal},
    *,
};
use sync_simulation_host::replay::events::{Command, Event, File, Status, Turn, Work};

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
fn only_legacy_execution_records_can_omit_planner_commands() {
    let run = record(short());
    let mut trace = run.trace;
    let mut legacy = trace.clone();
    legacy.version = 2;
    assert!(legacy.clone().replay().unwrap_err().contains("legacy"));
    legacy.execution.as_mut().unwrap().commands = None;
    let json = serde_json::to_string(&legacy).unwrap();
    assert!(!json.contains("\"commands\""));
    let restored: Trace = serde_json::from_str(&json).unwrap();
    assert_eq!(restored.replay().unwrap(), run.result.unwrap());
    trace.execution.as_mut().unwrap().commands = None;
    assert_eq!(trace.replay().unwrap_err(), "missing planner commands");
}

#[test]
fn replay_rejects_changes_to_the_logical_plan_even_with_identical_io() {
    let run = record(short());
    run.result.unwrap();
    let original = run.trace;
    let recorded = original
        .execution
        .as_ref()
        .unwrap()
        .commands
        .as_ref()
        .unwrap();
    let end = recorded.len();
    let at = recorded
        .iter()
        .position(|step| {
            matches!(
                step.command,
                Command::File {
                    action: File::Admit { .. },
                    ..
                }
            )
        })
        .expect("file admission");
    let next = recorded
        .iter()
        .position(|step| step != &recorded[0])
        .unwrap();
    for (case, step) in [
        (0, end - 1),
        (1, end),
        (2, 0),
        (3, at),
        (4, at),
        (5, at),
        (6, 0),
    ] {
        let mut trace = original.clone();
        let commands = trace.execution.as_mut().unwrap().commands.as_mut().unwrap();
        match case {
            0 => {
                commands.pop();
            }
            1 => commands.push(commands[0].clone()),
            2 => commands.swap(0, next),
            3 => commands[at].command = Command::Turn(Turn::Stop),
            4 => commands[at].after += 1,
            5 => {
                let Command::File { entry, .. } = &mut commands[at].command else {
                    panic!()
                };
                entry.clear();
            }
            _ => commands.clear(),
        }
        assert_eq!(
            trace.replay().unwrap_err(),
            format!("replay diverged at planner command {step}")
        );
    }
}

#[test]
fn replay_distinguishes_recovery_decisions_before_the_next_io() {
    // An edit during download with a failure after the write exercises
    // both queued upload refreshes and download journal recovery.
    let run = record(Scenario::generate_with_edits(3, true));
    assert_eq!(run.trace.clone().replay().unwrap(), run.result.unwrap());
    let actual = run.trace.execution.unwrap();
    for (issued, substitute) in [
        (File::RefreshQueued, File::RecoverReceipt),
        (File::ResumeRefresh, File::ResumeDefer),
        (File::RecoverDownload, File::Download),
        (File::VerifyJournal, File::CheckSource),
    ] {
        let mut changed = actual.clone();
        let (index, action) = changed
            .commands
            .as_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
            .find_map(|(i, step)| match &mut step.command {
                Command::File { action, .. } if *action == issued => Some((i, action)),
                _ => None,
            })
            .unwrap_or_else(|| panic!("missing {issued:?}"));
        *action = substitute;
        assert_eq!(
            changed.verify(&actual).unwrap_err(),
            format!("replay diverged at planner command {index}")
        );
    }
}

#[test]
fn a_pull_can_install_the_owner_before_a_waiting_watcher_reads() {
    let run = record(Scenario::generate_with_edits(10, true));
    let expected = run.result.unwrap();
    assert_eq!(run.trace.replay().unwrap(), expected);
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
        let execution = Execution::new(
            (expected.events.clone(), expected.commands.clone().unwrap()),
            &run.result,
        );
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
    let failed = |phase, cause| Execution::new((vec![], vec![]), &Err(Failure { phase, cause }));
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
    let commands = evidence.commands.as_ref().unwrap();
    assert!(
        commands
            .windows(2)
            .all(|pair| pair[0].after <= pair[1].after)
    );
    assert!(commands.iter().all(|step| step.after <= events.len()));
    assert!(
        commands
            .iter()
            .any(|step| matches!(step.command, Command::Turn(Turn::Pull)))
    );
    assert!(
        commands
            .iter()
            .any(|step| matches!(step.command, Command::Turn(Turn::Push { .. })))
    );
    let file = |accept: fn(File) -> bool| {
        commands.iter().any(|step| {
            matches!(
                step.command, Command::File { action, .. } if accept(action)
            )
        })
    };
    assert!(file(|action| matches!(action, File::Admit { .. })));
    assert!(file(|action| matches!(action, File::Complete { .. })));
    assert!(file(|action| action == File::Seal));
    assert!(file(|action| action == File::Install));
    assert!(file(|action| action == File::Download));
    assert!(file(|action| action == File::Fetch));
    let serialized = serde_json::to_string(commands).unwrap();
    assert!(!serialized.contains(".md") && !serialized.contains("00000000-0000-4000"));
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
