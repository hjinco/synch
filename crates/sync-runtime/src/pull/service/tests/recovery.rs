use super::*;

const CONFIG: &str = ".obsidian/graph.json";

fn at(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        encrypted_metadata: path.into(),
        revision,
        ..state(id, seq)
    }
}

fn config(pages: Vec<Page>) -> Vault {
    let mut v = Vault::new(pages);
    v.cursor.set(100);
    v.rows.insert("owner".into(), owner("owner", CONFIG, 1));
    v
}

fn pending_edit() -> Pending {
    Pending {
        entry_id: "owner".into(),
        mutation_id: "edit".into(),
        op: crate::Operation::Upsert,
        base_revision: 1,
        blob_id: Some("local".into()),
        encrypted_metadata: CONFIG.into(),
    }
}

#[test]
fn omitted_entries_leave_the_pending_edit_and_cursor_untouched() {
    let mut v = config(vec![page(101, false, vec![])]);
    v.pending.insert("owner".into(), pending_edit());
    v.recover_ids(&["owner"]).unwrap();
    assert!(v.applied.borrow().is_empty());
    assert!(v.downloads.borrow().is_empty());
    assert_eq!(v.cursor.get(), 100);
}

#[test]
fn an_unconfirmed_owner_aborts_before_any_file_or_checkpoint_changes() {
    for (target, revision, message) in [
        (100, None, "current path owner"),
        (101, Some(2), "target cursor"),
        (100, Some(1), "current path owner"),
    ] {
        let rows = revision
            .into_iter()
            .map(|rev| at("owner", CONFIG, 95, rev))
            .collect();
        let mut v = config(vec![
            page(100, false, vec![at("old", CONFIG, 90, 2)]),
            page(target, false, rows),
        ]);
        v.rows.get_mut("owner").unwrap().revision = Some(2);
        let error = v.recover_ids(&["old"]).unwrap_err();
        assert!(error.contains(message), "{error}");
        assert!(v.applied.borrow().is_empty());
        assert!(v.downloads.borrow().is_empty());
        assert!(v.checkpoints.borrow().is_empty());
    }
}

#[test]
fn newest_config_wins_even_when_the_owner_arrives_in_a_later_request_batch() {
    for seq in [90, 99] {
        let v = config(vec![
            page(100, false, vec![at("old", CONFIG, seq, 2)]),
            page(100, false, vec![at("owner", CONFIG, 95, 1)]),
        ]);
        let mut ids = vec!["old".to_string()];
        ids.extend((0..99).map(|i| i.to_string()));
        ids.extend(["owner".into(), "old".into()]);
        v.service()
            .recover_entry_states(ids)
            .now_or_never()
            .unwrap()
            .unwrap();
        let requests = v.requests.borrow();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["entryIds"].as_array().unwrap().len(), 100);
        assert_eq!(requests[1]["targetCursor"], 100);
        assert_eq!(requests[1]["entryIds"], json!(["owner"]));
        let loser = if seq < 95 { "old" } else { "owner" };
        let applied = v.applied.borrow();
        assert!(
            applied
                .iter()
                .flat_map(|a| &a.writes)
                .any(|w| matches!(w, Write::Supersede { entry_id, .. } if entry_id == loser)),
            "{applied:?}"
        );
        assert!(!v.downloads.borrow().iter().any(|id| id == loser));
        assert_eq!(v.cursor.get(), 100);
    }
}

#[test]
fn an_applied_owner_is_context_only_unless_its_pending_base_needs_reconciliation() {
    for (stored, incoming, reconcile) in [(1, 1, false), (1, 2, true), (2, 2, true)] {
        let mut v = config(vec![
            page(100, false, vec![at("old", CONFIG, 90, 2)]),
            page(100, false, vec![at("owner", CONFIG, 95, incoming)]),
        ]);
        v.rows.get_mut("owner").unwrap().revision = Some(stored);
        v.pending.insert("owner".into(), pending_edit());
        v.recover_ids(&["old"]).unwrap();
        let applied = v.applied.borrow();
        let mut writes = applied.iter().flat_map(|app| &app.writes);
        assert!(
            writes
                .clone()
                .any(|w| matches!(w, Write::Supersede { entry_id, .. } if entry_id == "old"))
        );
        assert_eq!(
            writes
                .clone()
                .any(|w| matches!(w, Write::Clear { mutation_id } if mutation_id == "edit")),
            reconcile
        );
        assert_eq!(
            writes
                .clone()
                .any(|w| matches!(w, Write::Install { entry_id } if entry_id == "owner")),
            reconcile
        );
        let updated = writes.find_map(|w| match w {
            Write::Upsert { row } if row.entry_id == "owner" => row.revision,
            _ => None,
        });
        assert_eq!(updated, reconcile.then_some(incoming));
        assert_eq!(v.cursor.get(), 100);
    }
}

#[test]
fn legacy_pages_can_repeat_unrelated_owners_without_decrypting_them() {
    let old = at("old", CONFIG, 90, 2);
    let invalid = at("unrelated", "invalid", 1, 1);
    let first = || page(100, true, vec![invalid.clone(), old.clone()]);
    let v = config(vec![
        first(),
        first(),
        page(100, false, vec![at("owner", CONFIG, 95, 1)]),
    ]);
    v.recover_ids(&["old"]).unwrap();
    assert_eq!(*v.decoded.borrow(), ["old", "owner"]);
    assert_eq!(v.requests.borrow().len(), 3);
    assert!(v.downloads.borrow().is_empty());
    assert_eq!(v.cursor.get(), 100);
}

#[test]
fn a_cycle_of_moving_owners_releases_all_paths_before_reassigning_them() {
    let moves = [("a", "b.md"), ("b", "c.md"), ("c", "a.md")];
    let mut v = Vault::new(
        moves
            .iter()
            .enumerate()
            .map(|(i, (id, path))| page(100, false, vec![at(id, path, 90 + i as u64, 2)]))
            .collect(),
    );
    v.cursor.set(100);
    for (id, _) in moves {
        v.rows.insert(id.into(), owner(id, &format!("{id}.md"), 1));
    }
    v.recover_ids(&["a"]).unwrap();
    assert_eq!(*v.decoded.borrow(), ["a", "b", "c"]);
    let applied = v.applied.borrow();
    assert_eq!(applied.len(), 1);
    let mut released = vec![];
    let mut assigned = vec![];
    for write in &applied[0].writes {
        match write {
            Write::Release { row } => {
                assert!(assigned.is_empty());
                released.push(row.entry_id.as_str());
            }
            Write::Upsert { row } => {
                assigned.push((row.entry_id.as_str(), row.path.as_deref().unwrap()))
            }
            Write::Conflict { .. } => panic!("a rename cycle must not create conflict copies"),
            _ => {}
        }
    }
    released.sort();
    assigned.sort();
    assert_eq!(released, ["a", "b", "c"]);
    assert_eq!(assigned, moves);
    assert_eq!(v.cursor.get(), 100);
}
