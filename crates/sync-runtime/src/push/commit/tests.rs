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
fn reordered_replies_match_the_original_entry_and_base_revision() {
    let mut first = request("a");
    first["entryId"] = json!("file-1");
    first["baseRevision"] = json!(0);
    let mut reply = accepted("a", 10);
    reply["entryId"] = json!("file-1");
    reply["revision"] = json!(1);

    let batch = from_value::<Vec<Request>>(json!([first, request("b")])).unwrap();
    let replies = from_value(json!([accepted("b", 11), reply])).unwrap();
    let decisions = wire::validate(&batch, replies).unwrap();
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
        Some(crate::push::service::Deferral::Superseded)
    );
    assert_eq!(
        verify_delete(true, true, false),
        Some(crate::push::service::Deferral::Restored)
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

#[test]
fn only_matching_staged_content_can_be_published() {
    let queued = || from_value::<Box<Request>>(request("a")).unwrap();
    let ready = || ReadyContent {
        mutation_id: "a".into(),
        entry_id: "a".into(),
        base_revision: 3,
        reference: ContentRef::WholeV2("a".into()),
        hash: "h".into(),
        proof: PublicationProof::CommittedBase,
    };
    let publication = Publication::new(queued(), Some(ready())).unwrap();
    assert_eq!(
        serde_json::to_value(publication.wire("sealed")).unwrap(),
        json!({
            "mutationId":"a", "entryId":"a", "op":"upsert", "baseRevision":3,
            "blobId":"a", "encryptedMetadata":"sealed"
        })
    );
    assert!(Publication::new(queued(), None).is_err());
    for stale in [
        ReadyContent {
            reference: ContentRef::Block("a".into()),
            ..ready()
        },
        ReadyContent {
            reference: ContentRef::Manifest("a".into()),
            ..ready()
        },
        ReadyContent {
            entry_id: "other".into(),
            ..ready()
        },
        ReadyContent {
            base_revision: 2,
            ..ready()
        },
        ReadyContent {
            mutation_id: "other".into(),
            ..ready()
        },
        ReadyContent {
            reference: ContentRef::WholeV2("other".into()),
            ..ready()
        },
        ReadyContent {
            hash: "other".into(),
            ..ready()
        },
        ReadyContent {
            proof: PublicationProof::Uploaded,
            ..ready()
        },
    ] {
        assert!(Publication::new(queued(), Some(stale)).is_err());
    }
    let mut new_file = queued();
    new_file.mutation.base_revision = 0;
    assert!(
        Publication::new(
            new_file.clone(),
            Some(ReadyContent {
                base_revision: 0,
                ..ready()
            })
        )
        .is_err()
    );
    assert!(
        Publication::new(
            new_file,
            Some(ReadyContent {
                base_revision: 0,
                proof: PublicationProof::Uploaded,
                ..ready()
            })
        )
        .is_ok()
    );
    let mut delete = queued();
    delete.mutation.op = Operation::Delete;
    delete.mutation.hash = None;
    assert!(Publication::new(delete.clone(), None).is_err());
    delete.mutation.blob_id = None;
    delete.mutation.hash = Some("unexpected".into());
    assert!(Publication::new(delete.clone(), None).is_err());
    delete.mutation.hash = None;
    assert!(Publication::new(delete.clone(), Some(ready())).is_err());
    let delete = Publication::new(delete, None).unwrap();
    assert_eq!(
        serde_json::to_value(delete.wire("sealed")).unwrap()["blobId"],
        Value::Null
    );
}
