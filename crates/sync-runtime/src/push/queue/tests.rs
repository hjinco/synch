use super::*;
use serde_json::{Value, from_value, json};

fn row(id: &str, blocked: bool) -> Candidate {
    Candidate {
        entry_id: id.into(),
        blocked,
    }
}

#[test]
fn shared_selection_and_batch_vectors() {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../packages/sync-runtime/tests/fixtures/decisions.json"
    ))
    .unwrap();
    for case in cases["pushSelection"].as_array().unwrap() {
        let input = &case["input"];
        let mut queue = Queue::new(2, vec![]);
        queue
            .enqueue(from_value(input["inFlight"].clone()).unwrap())
            .unwrap();
        let rows: Vec<Candidate> = from_value(input["candidates"].clone()).unwrap();
        let ids: Vec<_> = rows.iter().map(|row| row.entry_id.clone()).collect();
        let selected = queue.select(
            &rows,
            from_value(input["deferred"].clone()).unwrap(),
            from_value(input["limit"].clone()).unwrap(),
            input["priority"].as_bool().unwrap(),
        );
        let load_regular = selected.is_none();
        let entries: Vec<_> = selected
            .unwrap_or_default()
            .iter()
            .map(|&i| &ids[i])
            .collect();
        assert_eq!(
            json!({"loadRegular":load_regular,"entryIds":entries}),
            case["expected"]
        );
    }
    for case in cases["pushBatches"].as_array().unwrap() {
        let input = &case["input"];
        assert_eq!(
            batch_size(
                from_value(input["ready"].clone()).unwrap(),
                input["timerExpired"].as_bool().unwrap(),
                input["preparationFinished"].as_bool().unwrap(),
                input["waitingForMemory"].as_bool().unwrap()
            ),
            case["expected"]
        );
    }
}

#[test]
fn priority_preserves_order_and_excludes_deferred_or_blocked_candidates() {
    let mut q = Queue::new(2, vec!["b".into(), "a".into(), "b".into()]);
    assert_eq!(q.priority(), ["b", "a"]);
    q.defer("b".into());
    assert_eq!(q.priority(), ["a"]);
    assert_eq!(q.select(&[row("a", true)], vec![], 1, true), None);
    assert_eq!(
        q.select(
            &[row("a", false), row("b", false), row("c", false)],
            vec!["a".into()],
            1,
            false
        ),
        Some(vec![2])
    );
    assert!(q.priority().is_empty());
    assert_eq!(
        q.select(&[row("blocked", true)], vec![], 1, false),
        Some(vec![])
    );
    assert!(q.excluded().contains(&"blocked".into()));
}

#[test]
fn out_of_order_workers_commit_in_admission_order_and_keep_ownership_until_apply() {
    let mut q = Queue::new(3, vec![]);
    q.enqueue(vec!["slow".into(), "a".into(), "b".into(), "later".into()])
        .unwrap();
    assert_eq!(q.start(), ["slow", "a", "b"]);
    assert!(q.start().is_empty());
    q.ready("b", Completion::Ready).unwrap();
    assert_eq!(q.start(), ["later"]);
    q.ready("a", Completion::Ready).unwrap();
    assert!(q.poll(false, false).unwrap().is_empty());
    assert_eq!(
        q.poll(true, false)
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["a", "b"]
    );
    assert_eq!(q.capacity(), MAX_OWNED - 4);
    assert_eq!(q.select(&[row("a", false)], vec![], 1, true), Some(vec![]));
    q.ready("later", Completion::Ready).unwrap();
    q.committed();
    assert_eq!(q.capacity(), MAX_OWNED - 2);
    assert_eq!(
        q.poll(false, true)
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["later"]
    );
    q.committed();
    q.ready("slow", Completion::Ready).unwrap();
    assert_eq!(
        q.poll(false, false)
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["slow"]
    );
    q.committed();
    q.enqueue(vec![]).unwrap();
    assert_eq!(q.poll(false, false), None);
}

#[test]
fn yielding_joins_started_work_and_keeps_unstarted_entries_visible_to_the_final_query() {
    let mut q = Queue::new(1, vec![]);
    q.defer("deferred".into());
    q.enqueue(vec!["active".into(), "waiting".into()]).unwrap();
    q.start();
    q.yield_work();
    assert_eq!(q.capacity(), 0);
    assert!(q.poll(false, false).unwrap().is_empty());
    q.ready("active", Completion::Ready).unwrap();
    assert!(q.start().is_empty());
    assert_eq!(
        q.poll(false, false)
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>(),
        ["active"]
    );
    q.committed();
    assert_eq!(q.poll(false, false), None);
    q.end_preparation();
    assert_eq!(q.excluded(), ["deferred"]);
}

#[test]
fn invalid_admission_or_completion_does_not_change_the_queue() {
    let mut q = Queue::new(0, vec![]);
    assert!(q.enqueue(vec!["a".into(), "a".into()]).is_err());
    assert_eq!(q.capacity(), MAX_OWNED);
    q.enqueue((0..MAX_OWNED).map(|i| i.to_string()).collect())
        .unwrap();
    assert!(q.enqueue(vec!["extra".into()]).is_err());
    assert!(q.ready("0", Completion::Ready).is_err());
    assert_eq!(q.start(), ["0"]);
    assert!(q.start().is_empty());
    q.ready("0", Completion::Ready).unwrap();
    assert!(q.ready("0", Completion::Ready).is_err());
}

#[test]
fn ciphertext_is_bounded_and_never_committable_until_dispatched_and_acknowledged() {
    let mut q = Queue::new(2, vec![]);
    q.enqueue((0..6).map(|i| i.to_string()).collect()).unwrap();
    assert_eq!(q.start(), ["0", "1"]);
    assert!(q.prepared("2").is_err());
    q.prepared("1").unwrap();
    assert!(q.prepared("1").is_err());
    assert!(q.ready("1", Completion::Ready).is_err());
    assert_eq!(q.dispatch(), [Dispatch::Upload("1".into())]);
    assert!(q.prepared("1").is_err());
    assert!(q.ready("1", Completion::Ready).is_err());
    assert!(q.begin_upload("1", false).unwrap());
    assert!(q.begin_upload("1", false).is_err());
    assert_eq!(q.start(), ["2"]);
    q.prepared("0").unwrap();
    assert_eq!(q.dispatch(), [Dispatch::Upload("0".into())]);
    assert!(q.start().is_empty());
    q.prepared("2").unwrap();
    assert!(q.dispatch().is_empty());
    assert!(q.start().is_empty());
    assert_eq!(q.capacity(), MAX_OWNED - 6);
    assert!(q.poll(true, true).unwrap().is_empty());
    q.ready("1", Completion::Ready).unwrap();
    assert_eq!(q.dispatch(), [Dispatch::Upload("2".into())]);
    assert_eq!(q.start(), ["3"]);
    assert_eq!(
        q.poll(false, true).unwrap(),
        [("1".into(), Completion::Ready)]
    );
}

#[test]
fn queued_and_in_flight_puts_keep_the_drain_open_until_released_or_complete() {
    let mut q = Queue::new(1, vec![]);
    q.enqueue(vec!["a".into(), "b".into()]).unwrap();
    q.enqueue(vec![]).unwrap();
    q.start();
    q.prepared("a").unwrap();
    assert_eq!(q.dispatch(), [Dispatch::Upload("a".into())]);
    assert!(q.begin_upload("a", false).unwrap());
    q.start();
    q.prepared("b").unwrap();
    q.yield_work();
    assert_eq!(q.poll(true, true), Some(vec![]));
    assert_eq!(q.dispatch(), [Dispatch::Release("b".into())]);
    assert!(q.dispatch().is_empty());
    assert_eq!(q.poll(true, true), Some(vec![]));
    q.ready("a", Completion::Ready).unwrap();
    assert_eq!(
        q.poll(false, false).unwrap(),
        [("a".into(), Completion::Ready)]
    );
    q.committed();
    assert_eq!(q.poll(false, false), None);
}

#[test]
fn dispatch_takes_prepared_files_in_admission_order() {
    let mut q = Queue::new(2, vec![]);
    q.enqueue(vec!["a".into(), "b".into()]).unwrap();
    q.start();
    q.prepared("b").unwrap();
    q.prepared("a").unwrap();
    assert_eq!(
        q.dispatch(),
        [Dispatch::Upload("a".into()), Dispatch::Upload("b".into())]
    );
}
