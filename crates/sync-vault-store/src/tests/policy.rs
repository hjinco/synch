//! Local queue evidence must survive persistence without crossing the host edit boundary.
use super::*;
use sync_content::v3::KeyVersion;

fn legacy(id: &str, mutation_id: &str) -> Update {
    Update {
        entry_id: id.into(),
        dirty: Some(Dirty {
            pending: serde_json::from_value(mutation(id)).unwrap(),
            mutation_id: mutation_id.into(),
            base_v3: None,
            base_blob_id: Some("base".into()),
            base_hash: Some("base-hash".into()),
            created_at: 5.0,
            blocked: None,
        }),
        ..Default::default()
    }
}

const GRACE: EditPolicy = EditPolicy {
    track_v2: true,
    key_version: KeyVersion::MIN,
};

#[test]
fn only_fresh_local_edits_can_gain_a_v2_queue_marker() {
    let memory = Memory::default();
    let mut wire = json!(legacy("host", "incoming"));
    wire["queueV2"] = json!(true);
    wire["localV3Key"] = json!(1);
    wire["dirty"]["queuedV2"] = json!(true);
    apply(&memory, json!({"reconcile": [wire]})).unwrap();
    let normal = EditPolicy {
        track_v2: false,
        ..GRACE
    };
    block_on(run(&memory, Op::reconcile([legacy("normal", "n")], normal))).unwrap();
    block_on(run(&memory, Op::reconcile([legacy("local", "m")], GRACE))).unwrap();

    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    for (id, tracked) in [("host", false), ("normal", false), ("local", true)] {
        let row = reopened.get(id).unwrap().pending().unwrap();
        assert_eq!(row.queued_v2(), tracked);
        assert!(!row.queued_block);
        assert!(
            ask(&reopened, json!({"dirty":id}))
                .get("queuedV2")
                .is_none()
        );
    }

    // A stale item at the end of the batch must not retire the first marker.
    let dispatch = |batch| block_on(run(&reopened, Op::DispatchV2(batch))).unwrap();
    let current = ("local".to_owned(), "m".to_owned());
    assert!(!dispatch(vec![
        current.clone(),
        ("normal".into(), "old".into())
    ]));
    assert!(
        reopened
            .get("local")
            .unwrap()
            .pending()
            .unwrap()
            .queued_v2()
    );
    assert!(dispatch(vec![current]));
    for (id, tracked) in [("m", false), ("new", true)] {
        block_on(run(&reopened, Op::reconcile([legacy("local", id)], GRACE))).unwrap();
        assert_eq!(
            reopened
                .get("local")
                .unwrap()
                .pending()
                .unwrap()
                .queued_v2(),
            tracked
        );
    }
}

#[test]
fn typed_acknowledgement_observes_private_v2_markers_across_restart() {
    let memory = Memory::default();
    block_on(run(&memory, Op::reconcile([legacy("a", "m")], GRACE))).unwrap();
    let before = memory.get("a").unwrap().state();
    let mut next = StateInput::from(before.clone());
    next.dirty = None;
    let stale = PushWrite::observed(Some(before.clone()), next, false);
    block_on(run(&memory, Op::DispatchV2(vec![("a".into(), "m".into())]))).unwrap();
    block_on(run(
        &memory,
        Op::FollowV2 {
            entry: "a".into(),
            mutation: "m".into(),
            deleted: true,
        },
    ))
    .unwrap();

    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    let current = reopened.get("a").unwrap();
    let pending = current.pending().unwrap();
    assert!(pending.deleted_after_v2());
    assert!(!pending.queued_v2());
    assert_eq!(json!(before), json!(current.state()));
    assert!(!block_on(run(&reopened, Op::CommitPush(vec![stale]))).unwrap());
    assert_eq!(reopened.get("a").unwrap(), current);
}
