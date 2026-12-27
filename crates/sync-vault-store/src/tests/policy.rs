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

#[test]
fn only_fresh_local_edits_can_gain_a_v2_queue_marker() {
    let memory = Memory::default();
    let mut wire = json!(legacy("host", "incoming"));
    wire["edit"] = json!("V2");
    wire["dirty"]["queuedV2"] = json!(true);
    apply(&memory, json!({"reconcile": [wire]})).unwrap();
    block_on(run(
        &memory,
        Op::reconcile([legacy("local", "m")], KeyVersion::MIN),
    ))
    .unwrap();

    let reopened = Memory::default();
    memory.reopen_into(&reopened);
    for (id, tracked) in [("host", false), ("local", true)] {
        let row = reopened.get(id).unwrap().pending().unwrap();
        assert_eq!(row.queued_v2(), tracked);
        assert!(!row.queued_block());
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
        ("host".into(), "old".into())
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
        block_on(run(
            &reopened,
            Op::reconcile([legacy("local", id)], KeyVersion::MIN),
        ))
        .unwrap();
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
    block_on(run(
        &memory,
        Op::reconcile([legacy("a", "m")], KeyVersion::MIN),
    ))
    .unwrap();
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

#[test]
fn local_creates_keep_only_the_latest_save_and_check_the_disk_before_cancellation() {
    let id = "00000000-0000-4000-8000-00000000000b";
    let first = "00000000-0000-4000-8000-00000000000c";
    let last = "00000000-0000-4000-8000-00000000000d";
    let key = KeyVersion::new(9).unwrap();
    for v3 in [false, true] {
        let create = |mutation| {
            let mut edit = v3::local_create(mutation);
            if !v3 {
                let pending = &mut edit.dirty.as_mut().unwrap().pending;
                pending.v3 = None;
                pending.blob_id = Some("blob".into());
                let local = edit.local.as_mut().unwrap();
                local.v3 = None;
                local.blob_id = pending.blob_id.clone();
            }
            edit
        };
        let edits = Edits::default();
        let plan = Plan::new(Op::reconcile([create(first), create(last)], key));
        let (writes, changes) = edits.decide(&plan, vec![vec![]], vec![]).unwrap().unwrap();
        assert!(writes.is_empty());
        assert!(edits.is_empty());
        edits.apply(changes);
        assert_eq!(edits.progress().total_entries, 1);
        let lookups = [
            Lookup::pending(Some(1), vec![]),
            Lookup::MutationId(first.into()),
            Lookup::LocalPath("new.md".into()),
        ];
        let rows = edits.read(&lookups, vec![vec![]; 3]);
        assert_eq!(rows[0][0].entry_id, id);
        assert_eq!(rows[0][0].pending_mutation_id.as_deref(), Some(last));
        assert!(rows[0][0].queued_upsert());
        assert!(rows[1].is_empty());
        assert_eq!(rows[0], rows[2]);

        let cancel = Plan::new(Op::reconcile(
            [Update {
                entry_id: id.into(),
                local: create(last).local,
                delete_entry: true,
                ..Default::default()
            }],
            key,
        ));
        let other = Record::empty(id.into());
        assert!(
            edits
                .decide(&cancel, vec![vec![other]], vec![])
                .unwrap()
                .is_none()
        );
        assert_eq!(edits.read(&lookups, vec![vec![]; 3]), rows);
        let (writes, changes) = edits
            .decide(&cancel, vec![vec![]], vec![])
            .unwrap()
            .unwrap();
        assert!(writes.is_empty());
        edits.apply(changes);
        assert!(edits.is_empty());
        assert_eq!(edits.progress(), Progress::default());
    }
}

#[test]
fn a_save_over_a_newer_remote_head_persists_only_the_accepted_base() {
    let store = Memory::default();
    apply(&store, json!({"upsert": {"entry": remote("a", "a.md", 1)}})).unwrap();
    apply(&store, json!({"markDirty": {"mutation": mutation("a")}})).unwrap();
    apply(&store, json!({"applyRemote": remote("a", "a.md", 2)})).unwrap();
    block_on(run(&store, Op::ClearMutation("m-a".into()))).unwrap();
    let old = store.get("a").unwrap();
    assert_eq!((old.base_revision, old.remote_revision), (1, 2));
    assert!(!old.is_dirty());

    let mut save = legacy("a", "new");
    let dirty = save.dirty.as_mut().unwrap();
    dirty.pending.base_revision = 2;
    dirty.base_hash = old.remote_hash.clone();
    dirty.base_blob_id = old.remote_blob_id.clone();
    save.local = Some(Row {
        hash: dirty.pending.hash.clone(),
        blob_id: dirty.pending.blob_id.clone(),
        ..old.local().unwrap()
    });
    let plan = Plan::new(Op::reconcile([save], KeyVersion::MIN));
    let edits = Edits::default();
    let (writes, changes) = edits
        .decide(&plan, vec![vec![old]], vec![])
        .unwrap()
        .unwrap();
    assert_eq!(writes.put.len(), 1);
    let accepted = &writes.put[0];
    assert!(!accepted.is_dirty());
    assert_eq!(accepted.base_revision, 2);
    assert_eq!(accepted.local_hash, accepted.remote_hash);
    edits.apply(changes);
    let rows = edits.read(&[Lookup::Id("a".into())], vec![writes.put]);
    assert_eq!(rows[0][0].pending_mutation_id.as_deref(), Some("new"));
    assert_eq!(rows[0][0].base_revision, 2);
}

#[test]
fn staged_edits_reserve_space_until_applied_or_aborted() {
    let edits = Edits::with_limit(4096);
    let key = KeyVersion::new(9).unwrap();
    let first = "00000000-0000-4000-8000-00000000000c";
    let last = "00000000-0000-4000-8000-00000000000d";
    let save = |mutation| {
        let plan = Plan::new(Op::reconcile([v3::local_create(mutation)], key));
        edits.decide(&plan, vec![vec![]], vec![]).unwrap().unwrap()
    };
    let (writes, staged) = save(first);
    assert!(writes.is_empty());
    assert_eq!(save(last).0.put.len(), 1);
    drop(staged);
    let (writes, staged) = save(first);
    assert!(writes.is_empty());
    edits.apply(staged);

    // A rejected write must not discard the previous edit.
    let (writes, aborted) = save(last);
    assert_eq!(writes.put.len(), 1);
    drop(aborted);
    let pending = [Lookup::pending(Some(1), vec![])];
    let visible = edits.read(&pending, vec![vec![]]);
    assert_eq!(visible[0][0].pending_mutation_id.as_deref(), Some(first));

    let (writes, changes) = save(last);
    edits.apply(changes);
    assert!(edits.is_empty());
    assert_eq!(edits.progress(), Progress::default());
    let durable = &writes.put[0];
    assert_eq!(durable.pending_mutation_id.as_deref(), Some(last));
    assert!(durable.pending().unwrap().queued_block());
    assert!(save(first).0.is_empty());
}

#[test]
fn mixed_queue_pages_include_durable_edits_in_creation_order() {
    let edits = Edits::with_limit(4096);
    let create = |id: &str, time| {
        let mut update = v3::local_create(&format!("m-{id}"));
        update.entry_id = id.into();
        let local = update.local.as_mut().unwrap();
        local.entry_id = id.into();
        local.path = Some(format!("{id}.md"));
        local.v3 = None;
        local.blob_id = Some("blob".into());
        let dirty = update.dirty.as_mut().unwrap();
        dirty.pending.entry_id = id.into();
        dirty.pending.v3 = None;
        dirty.pending.blob_id = local.blob_id.clone();
        dirty.created_at = time;
        update
    };
    let plan = Plan::new(Op::reconcile(
        [create("b", 1.), create("a", 2.)],
        KeyVersion::MIN,
    ));
    let (writes, changes) = edits
        .decide(&plan, vec![vec![], vec![]], vec![])
        .unwrap()
        .unwrap();
    assert_eq!(writes.put.len(), 1);
    assert!(writes.put[0].pending().unwrap().queued_v2());
    edits.apply(changes);
    assert_eq!(edits.progress().total_entries, 1);
    for (exclude, expected) in [(vec![], "b"), (vec!["b".to_owned()], "a")] {
        let page = writes
            .put
            .iter()
            .filter(|r| !exclude.contains(&r.entry_id))
            .cloned()
            .collect();
        let rows = edits.read(&[Lookup::pending(Some(1), exclude)], vec![page]);
        assert_eq!(rows[0].len(), 1);
        assert_eq!(rows[0][0].entry_id, expected);
    }
}

#[test]
fn overflow_does_not_replace_a_dispatched_v2_create_even_after_another_save() {
    let create = |mutation| {
        let mut update = v3::local_create(mutation);
        let pending = &mut update.dirty.as_mut().unwrap().pending;
        pending.v3 = None;
        pending.blob_id = Some("blob".into());
        let local = update.local.as_mut().unwrap();
        local.v3 = None;
        local.blob_id = pending.blob_id.clone();
        Plan::new(Op::reconcile([update], KeyVersion::MIN))
    };
    let queued = create("first")
        .decide(vec![vec![]], vec![])
        .unwrap()
        .unwrap()
        .put;
    let id = queued[0].entry_id.clone();
    let dispatch = Plan::new(Op::DispatchV2(vec![(id.clone(), "first".into())]));
    let mut disk = dispatch.decide(vec![queued], vec![]).unwrap().unwrap().put;
    disk[0]
        .extra
        .insert("extension".into(), json!({"data": [2]}));
    assert!(!disk[0].pending().unwrap().queued_v2());
    for (limit, repeated) in [(4096, false), (8192, true)] {
        let edits = Edits::with_limit(limit);
        if repeated {
            let (writes, changes) = edits
                .decide(&create("second"), vec![disk.clone()], vec![])
                .unwrap()
                .unwrap();
            assert!(writes.is_empty());
            edits.apply(changes);
        }
        assert!(
            edits
                .decide(&create("third"), vec![disk.clone()], vec![])
                .unwrap()
                .is_none()
        );
        let read = |edits: Edits| {
            edits.read(&[Lookup::Id(id.clone())], vec![disk.clone()])[0][0]
                .pending_mutation_id
                .clone()
                .unwrap()
        };
        assert_eq!(read(edits), if repeated { "second" } else { "first" });
        assert_eq!(read(Edits::default()), "first");
    }
}
