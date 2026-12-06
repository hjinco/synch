use sync_runtime::scheduler::{Action, Completed, Event, Schedule, Work};

#[test]
fn interrupted_batch_prioritizes_recovery_without_losing_new_notifications() {
    let mut schedule = Schedule::default();
    schedule.dispatch(Event::Start);
    let run = schedule.status().generation;
    schedule.queue(Work::Both);
    assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
    schedule.requeue(Some(vec!["owner".into()]));
    assert_eq!(
        schedule.begin_batch(run),
        Some(Action::Push {
            priority_entry_ids: &["owner".into()]
        })
    );
    schedule.queue(Work::Pull);
    assert!(schedule.should_yield_push(run));
    assert_eq!(
        schedule.advance_batch(
            run,
            Completed::Push {
                has_more: false,
                should_pull_after_push: false,
                stop_reason: None,
            }
        ),
        Some(Action::Pull)
    );
    assert_eq!(schedule.advance_batch(run, Completed::Pull), None);
    assert_eq!(schedule.begin_batch(run), Some(Action::Pull));
}

#[test]
fn late_completion_cannot_consume_a_restarted_batch() {
    let mut schedule = Schedule::default();
    schedule.dispatch(Event::Start);
    let old = schedule.status().generation;
    schedule.queue(Work::Pull);
    schedule.begin_batch(old);
    schedule.dispatch(Event::Stop);
    assert_eq!(schedule.dispatch(Event::Connected), None);
    schedule.dispatch(Event::Start);
    let current = schedule.status().generation;
    schedule.queue(Work::Pull);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
    assert_eq!(schedule.advance_batch(old, Completed::Pull), None);
    schedule.requeue(None);
    assert_eq!(schedule.begin_batch(current), Some(Action::Pull));
}
