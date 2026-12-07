use super::*;
use serde_json::{Value, from_value, json};

fn request(id: &str) -> Value {
    json!({"mutationId":id,"entryId":id,"op":"upsert","baseRevision":3,
        "hash":"h","baseHash":"h","blobId":id,"baseBlobId":id})
}

fn accepted(id: &str, cursor: u64) -> Value {
    json!({"mutationId":id,"entryId":id,"status":"accepted","revision":4,"cursor":cursor})
}

fn receipt(ids: &[&str], results: Vec<Value>) -> Result<Receipt, String> {
    match_results(
        ids.iter()
            .map(|id| from_value(request(id)).unwrap())
            .collect(),
        results
            .into_iter()
            .map(|v| from_value(v).unwrap())
            .collect(),
    )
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
            from_value(json!([request])).unwrap(),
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
fn reordered_mixed_reply_forgets_consumed_blobs_and_counts_only_completed_repairs() {
    let mut r=receipt(&["a","b","c"],vec![
        json!({"mutationId":"c","entryId":"c","status":"rejected","code":"stale_revision","expected":2,"received":3}),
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
                reply: 2,
                action: Action::Replace
            },
            RepairEffect {
                index: 2,
                reply: 0,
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
    let result = run.finish(false).result;
    assert_eq!(result.cursor, MAX_SAFE_INTEGER);
    assert!(result.should_pull_after_push);
    assert_eq!(result.mutations_requeued, 1);
    assert_eq!(result.conflicts_created, 1);
}

#[test]
fn delete_requires_the_current_mutation_and_an_absent_or_reowned_path() {
    assert_eq!(
        verify_delete(false, true, true),
        Some(crate::push::service::Deferral::Superseded)
    );
    assert_eq!(
        verify_delete(true, true, false),
        Some(crate::push::service::Deferral::Restored)
    );
    assert_eq!(verify_delete(true, true, true), None);
    assert_eq!(verify_delete(true, false, false), None);
}
