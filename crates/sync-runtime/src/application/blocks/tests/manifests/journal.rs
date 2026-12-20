use super::*;

#[test]
fn journal_failure_prevents_dispatch_even_when_the_mutation_was_saved() {
    for part in ["root", "cursor"] {
        let server = Rc::default();
        let client = Client::new(&server);
        client.0.tables.fail_part.set(Some(part));
        assert_eq!(
            client.push(0, &sample()),
            Err("Upload journal offline".into())
        );
        assert!(client.state().editable_v3(crate::VAULT_KEY_VERSION));
        assert!(client.0.tables.uploads.borrow().is_empty());
        assert!(server.status.borrow().is_null());
        assert!(server.manifest.writes.borrow().is_empty());
        assert_eq!(client.budget().usage().reserved, 0.);
    }
}

#[test]
fn lost_declaration_replays_the_exact_plan_after_restart() {
    for paged in [false, true] {
        let server = Rc::default();
        let first = Client::new(&server);
        let bytes = sample();
        let push = |client: &Client| {
            if paged {
                block_on(client.blocks().push(id(2), PATH, 0, repeated_digest()))
            } else {
                client.push(0, &bytes)
            }
        };
        server.manifest.lose_declaration.set(true);
        assert_eq!(push(&first), Err("lost declaration".into()));
        let pending = first.state().dirty.unwrap();
        assert_eq!(
            first.0.tables.uploads.borrow().len(),
            if paged { 3 } else { 2 }
        );
        let next = Client::new(&server);
        first.0.tables.reopen_into(&next.0.tables);
        next.0.next.set(500);
        assert_eq!(push(&next), Ok(33));
        assert_eq!(server.commit.borrow()["mutationId"], pending.mutation_id);
        assert_eq!(
            server.commit.borrow()["encryptedMetadata"],
            pending.encrypted_metadata
        );
        assert!(!server.cancelled.get());
        assert!(next.0.tables.uploads.borrow().is_empty());
    }
}

#[test]
fn a_session_with_a_different_key_leaves_the_manifest_journal_for_retry() {
    let server = Rc::default();
    let first = Client::new(&server);
    let bytes = sample();
    server.manifest.lose_declaration.set(true);
    assert_eq!(first.push(0, &bytes), Err("lost declaration".into()));
    let saved = first.state();
    let next = Client::new(&server);
    first.0.tables.reopen_into(&next.0.tables);
    next.write(&bytes);
    let mut incompatible = next.blocks();
    incompatible.version = KeyVersion::new(2).unwrap();
    assert_eq!(
        block_on(incompatible.push(id(2), PATH, 0, FileDigest::of(&bytes))),
        Err("Upload key version unavailable".into())
    );
    assert_eq!(next.state(), saved);
    assert_eq!(
        *next.0.tables.uploads.borrow(),
        *first.0.tables.uploads.borrow()
    );
    assert!(server.manifest.writes.borrow().is_empty());
    assert!(!server.cancelled.get());
    assert!(server.commits.borrow().is_empty());

    assert_eq!(next.push(0, &bytes), Ok(33));
    assert_eq!(
        server.commit.borrow()["mutationId"],
        saved.dirty.unwrap().mutation_id
    );
    assert!(next.0.tables.uploads.borrow().is_empty());
}

#[test]
fn malformed_or_unresolved_journals_cannot_change_the_transfer() {
    let server = Rc::default();
    let client = Client::new(&server);
    let bytes = sample();
    server.manifest.interrupt.set(true);
    server.status_error.set(Some("disconnected"));
    assert!(client.push(0, &bytes).is_err());
    let pending = client.state();
    server.status_error.set(None);
    server.manifest.busy.set(true);
    assert_eq!(
        client.push(0, &bytes),
        Err("Unresolved manifest object write".into())
    );
    server.manifest.busy.set(false);
    let missing = server.status.borrow()["missingCount"].clone();
    server.status.borrow_mut()["missingCount"] = json!(1);
    assert_eq!(
        client.push(0, &bytes),
        Err("Manifest progress disagrees with journal".into())
    );
    server.status.borrow_mut()["missingCount"] = missing;
    for ((_, _, key), value) in client.0.tables.uploads.borrow_mut().iter_mut() {
        if key == "root" {
            value.push(' ');
        }
    }
    assert_eq!(
        client.push(0, &bytes),
        Err("Missing or changed upload plan".into())
    );
    assert_eq!(client.state(), pending);
    assert!(!server.cancelled.get());
    assert!(server.commit.borrow().is_null());
}

#[test]
fn exact_tail_retry_or_new_ids_after_eviction() {
    for evict in [false, true] {
        let server = Rc::default();
        let client = Client::new(&server);
        let mut bytes = sample();
        client.push(0, &bytes).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        server.lose_put.set(true);
        server.status_error.set(Some("disconnected"));
        assert!(client.push(1, &bytes).is_err());
        let pending = client.state().dirty.unwrap();
        let old_root = pending
            .v3
            .unwrap()
            .content_ref
            .unwrap()
            .root_id()
            .to_string();
        let old_block = server.manifest.members.borrow()[&old_root.parse::<Id>().unwrap()]
            .iter()
            .find(|v| v["intent"] == "new")
            .unwrap()["blobId"]
            .clone();
        if evict {
            client.cache().unwrap().forget(old_block.as_str().unwrap());
            server.manifest.lost.take();
        }
        server.status_error.set(None);
        client.push(1, &bytes).unwrap();
        let commit = server.commit.borrow();
        assert_eq!(commit["mutationId"] != pending.mutation_id, evict);
        assert_eq!(commit["contentRef"]["rootId"] != old_root, evict);
        assert_eq!(server.cancelled.get(), evict);
        assert!(server.manifest.lost.borrow().is_none());
        assert!(client.0.tables.uploads.borrow().is_empty());
    }
}

#[test]
fn a_save_before_or_during_resumption_is_editable_after_confirmed_cancellation() {
    for before in [false, true] {
        let server = Rc::default();
        let first = Client::new(&server);
        let bytes = sample();
        server.manifest.lose_declaration.set(true);
        assert!(first.push(0, &bytes).is_err());
        let next = Client::new(&server);
        next.0.next.set(100);
        first.0.tables.reopen_into(&next.0.tables);
        let mut current = bytes.clone();
        if before {
            current[0] ^= 1;
        }
        next.write(&current);
        server.edit_on_put.set(!before);
        assert!(block_on(next.blocks().push(id(2), PATH, 0, FileDigest::of(&bytes))).is_err());
        assert!(server.cancelled.get());
        assert!(next.state().editable_v3(crate::VAULT_KEY_VERSION));
        assert!(next.0.tables.uploads.borrow().is_empty());
        assert!(server.commit.borrow().is_null());
        let saved = next.writer().files.borrow()[PATH].clone();
        assert_ne!(saved, bytes);
        assert_eq!(next.push(0, &saved), Ok(33));
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(&saved).sha256))
        );
    }
}

#[test]
fn a_cursor_from_another_attempt_cannot_resume_declarations() {
    let server = Rc::default();
    let client = Client::new(&server);
    let bytes = sample();
    server.manifest.lose_declaration.set(true);
    assert_eq!(client.push(0, &bytes), Err("lost declaration".into()));
    let state = client.state();
    let p = state.dirty.as_ref().unwrap();
    let key = (
        state.entry_id.clone(),
        p.mutation_id.clone(),
        "cursor".into(),
    );
    let mut parts = client.0.tables.uploads.borrow_mut();
    let cursor = parts.get_mut(&key).unwrap();
    let mut saved: Value = serde_json::from_str(cursor).unwrap();
    assert_eq!(saved["attempt"], *p.upload_attempt().unwrap());
    saved["attempt"]["operation"] = json!(id(999));
    *cursor = saved.to_string();
    drop(parts);
    assert_eq!(
        client.push(0, &bytes),
        Err("Mismatched manifest journal".into())
    );
    assert_eq!(client.state(), state);
    assert!(server.manifest.writes.borrow().is_empty());
    assert!(server.commit.borrow().is_null());
}

#[test]
fn a_transient_rescan_failure_keeps_the_declared_transfer() {
    let server = Rc::default();
    let first = Client::new(&server);
    use crate::test_support::faults::Point;
    let bytes = sample();
    server.manifest.lose_declaration.set(true);
    assert!(first.push(0, &bytes).is_err());
    let original = first.state();
    let next = Client::new(&server);
    first.0.tables.reopen_into(&next.0.tables);
    next.0.tables.faults.fail(Point::UploadScan, 1);
    assert_eq!(
        next.push(0, &bytes),
        Err("injected failure at UploadScan".into())
    );
    assert_eq!(next.state(), original);
    assert!(!server.cancelled.get());
    assert_eq!(next.push(0, &bytes), Ok(33));
    assert_eq!(
        server.commit.borrow()["mutationId"],
        original.dirty.unwrap().mutation_id
    );
}
