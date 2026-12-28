use super::*;
use crate::execution::publication::BatchReply;
use serde_json::{Value, from_value, json};

use crate::transfer::v2::push::whole::tests::{publication, request};
use sync_platform::MAX_SAFE_INTEGER;

fn accepted(id: &str, cursor: u64) -> Value {
    json!({"mutationId":id,"entryId":id,"status":"accepted","revision":4,"cursor":cursor})
}

fn receipt(ids: &[&str], results: Vec<Value>) -> Result<Receipt, String> {
    let batch = ids
        .iter()
        .map(|id| publication(request(id)))
        .collect::<Vec<_>>();
    match_results(
        &batch.iter().collect::<Vec<_>>(),
        results
            .into_iter()
            .map(|v| from_value(v).unwrap())
            .collect(),
    )
}

#[test]
fn protocol_effects_wait_for_the_entire_batch_to_validate() {
    use std::cell::Cell;

    // No blob ID or whole-file proof is needed by the receipt matcher.
    struct Item<'a>(&'a str, &'a Cell<usize>);
    impl Published for Item<'_> {
        fn key(&self) -> Key<'_> {
            Key {
                entry_id: self.0,
                mutation_id: self.0,
                base_revision: 3,
                op: Operation::Upsert,
            }
        }

        fn forget_on_accept(&self) -> Option<&str> {
            self.1.set(self.1.get() + 1);
            None
        }

        fn reject(&self, _: &str, _: Option<u64>, _: Option<u64>) -> Rejection<'_> {
            self.1.set(self.1.get() + 1);
            Rejection {
                action: Action::Fail,
                forget: None,
            }
        }
    }

    let applied = Cell::new(0);
    let batch = [&Item("first", &applied), &Item("last", &applied)];
    let responses = |revision| {
        from_value(json!([
            {"mutationId":"first","entryId":"first","status":"rejected","code":"retry"},
            {"mutationId":"last","entryId":"last","status":"accepted","cursor":10,"revision":revision}
        ])).unwrap()
    };
    assert!(match_results(&batch, responses(5)).is_err());
    // A valid acceptance followed by a rejection for a different base
    // must not evict the first upload or initiate a conflict repair.
    for rejected in [
        json!({"mutationId":"last","entryId":"last","status":"rejected","code":"stale_revision",
            "expectedBaseRevision":2,"receivedBaseRevision":4}),
        json!({"mutationId":"last","entryId":"last","status":"rejected","code":"stale_revision",
            "details":{"expectedBaseRevision":2,"receivedBaseRevision":4}}),
    ] {
        let mixed = from_value(json!([accepted("first", 9), rejected])).unwrap();
        assert!(match_results(&batch, mixed).is_err());
    }
    assert_eq!(applied.get(), 0);
    let mut receipt = match_results(&batch, responses(4)).unwrap();
    let effects = receipt.take_effects();
    assert_eq!(applied.get(), 2);
    assert!(effects.forget.is_empty());
    assert_eq!(effects.revisions, [None, Some(4)]);
    assert_eq!(effects.repairs[0].action, Action::Fail);
}

#[test]
fn batch_reply_requires_a_results_array() {
    let reply: BatchReply =
        from_value(json!({"cursor": 1, "results": [accepted("a", 1)]})).unwrap();
    assert_eq!(reply.results.len(), 1);
    for invalid in [json!({}), json!({"results": null}), json!({"results": {}})] {
        assert!(from_value::<BatchReply>(invalid).is_err());
    }
}

#[test]
fn rejects_ambiguous_or_unsafe_batches_before_returning_any_effect() {
    let a = accepted("a", 1);
    let mut request = request("a");
    request["baseRevision"] = json!(MAX_SAFE_INTEGER);
    let mut reply = a.clone();
    reply["revision"] = json!(MAX_SAFE_INTEGER + 1);
    assert!(
        match_results(
            &[&publication(request)],
            from_value(json!([reply])).unwrap()
        )
        .is_err()
    );
    for bad in [
        vec![a.clone()],
        vec![a.clone(), a.clone()],
        vec![a.clone(), accepted("b", 2), accepted("c", 3)],
        vec![a.clone(), accepted("b", MAX_SAFE_INTEGER + 1)],
    ] {
        assert!(receipt(&["a", "b"], bad).is_err());
    }
    for (field, value) in [
        ("entryId", json!("wrong")),
        ("revision", json!(5)),
        ("status", json!("unknown")),
        ("cursor", Value::Null),
    ] {
        let mut b = accepted("b", 2);
        b[field] = value;
        assert!(receipt(&["a", "b"], vec![a.clone(), b]).is_err());
    }
}

#[test]
fn reordered_replies_match_the_original_entry_and_base_revision() {
    let mut first = request("a");
    first["entryId"] = json!("file-1");
    first["baseRevision"] = json!(0);
    let mut reply = accepted("a", 10);
    reply["entryId"] = json!("file-1");
    reply["revision"] = json!(1);

    let batch = [&publication(first), &publication(request("b"))];
    let replies = from_value(json!([accepted("b", 11), reply])).unwrap();
    let decisions = wire::validate(batch.iter().map(|item| item.key()), replies).unwrap();
    assert!(matches!(
        decisions.as_slice(),
        [
            wire::Decision::Accepted {
                revision: 1,
                cursor: 10
            },
            wire::Decision::Accepted {
                revision: 4,
                cursor: 11
            }
        ]
    ));
}

#[test]
fn reordered_mixed_reply_forgets_consumed_blobs_and_counts_only_completed_repairs() {
    let mut r=receipt(&["a","b","c"],vec![
        json!({"mutationId":"c","entryId":"c","status":"rejected","code":"stale_revision","expectedBaseRevision":2,"receivedBaseRevision":3}),
        accepted("a",MAX_SAFE_INTEGER),
        json!({"mutationId":"b","entryId":"b","status":"rejected","code":"blob_not_found"}),
    ]).unwrap();
    let effects = r.take_effects();
    assert_eq!(effects.revisions, [Some(4), None, None]);
    assert_eq!(effects.forget, ["a", "b"]);
    assert!(matches!(
        effects.repairs.as_slice(),
        [
            RepairEffect {
                index: 1,
                error: _,
                action: Action::Replace
            },
            RepairEffect {
                index: 2,
                error: _,
                action: Action::Copy
            },
        ]
    ));
    let mut run = PushRun::new(MAX_SAFE_INTEGER - 3, vec![], None);
    r.applied(&mut run);
    assert_eq!(run.checkpoint(), MAX_SAFE_INTEGER - 3);
    assert!(r.pending());
    assert_eq!(r.repaired(&mut run, false).unwrap(), "requeued");
    assert_eq!(r.repaired(&mut run, true).unwrap(), "conflict");
    let result = run.finish(false);
    assert_eq!(result.cursor, MAX_SAFE_INTEGER);
    assert!(result.should_pull_after_push);
    assert_eq!(result.mutations_requeued, 1);
    assert_eq!(result.conflicts_created, 1);
}

#[test]
fn delete_requires_the_current_mutation_and_an_absent_or_reowned_path() {
    assert_eq!(
        verify_delete(false, true, true),
        Some(crate::transfer::v2::push::service::Deferral::Superseded)
    );
    assert_eq!(
        verify_delete(true, true, false),
        Some(crate::transfer::v2::push::service::Deferral::Restored)
    );
    assert_eq!(verify_delete(true, true, true), None);
    assert_eq!(verify_delete(true, false, false), None);
}

#[test]
fn rejection_details_follow_the_mutation_when_the_server_reorders_results() {
    let rejected = |id: &str| {
        json!({
            "mutationId":id,"entryId":id,"status":"rejected","code":"stale_revision",
            "message":format!("rejected {id}"),
            "details":{"expectedBaseRevision":1,"receivedBaseRevision":3}
        })
    };
    let mut first = rejected("a");
    first["expectedBaseRevision"] = json!(4);
    let mut second = rejected("b");
    second["expectedBaseRevision"] = Value::Null;
    let mut receipt = receipt(&["a", "b"], vec![second, first]).unwrap();
    let effects = receipt.take_effects();
    assert!(matches!(effects.repairs[0].action, Action::Stale));
    assert_eq!(effects.repairs[0].error.message, "rejected a");
    assert!(matches!(effects.repairs[1].action, Action::Copy));
    assert_eq!(effects.repairs[1].error.message, "rejected b");
}

#[test]
fn malformed_top_level_revisions_cannot_trigger_a_copy_from_nested_details() {
    for invalid in [
        json!("1"),
        json!(-1),
        json!(1.5),
        json!(MAX_SAFE_INTEGER + 1),
    ] {
        let mut receipt = receipt(&["a"],vec![json!({
            "mutationId":"a","entryId":"a","status":"rejected","code":"stale_revision",
            "expectedBaseRevision":invalid,"details":{"expectedBaseRevision":1,"receivedBaseRevision":3}
        })]).unwrap();
        assert!(matches!(
            receipt.take_effects().repairs[0].action,
            Action::Fail
        ));
    }
}
