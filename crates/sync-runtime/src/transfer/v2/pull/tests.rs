use super::*;
use super::{
    groups::OtherEntry,
    placement::{Owner, PathClaim},
};
use serde_json::{Value, from_value, json};

mod writes;

fn item(id: &str, seq: u64) -> Value {
    json!({
        "entryId": id, "updatedSeq": seq, "revision": 2, "path": "config.json",
        "managedLive": true, "applied": false, "contextOnly": false,
        "deleted": false, "excluded": false
    })
}

fn manifest(items: Value) -> Manifest {
    Manifest::new(from_value(items).unwrap())
}

#[test]
fn managed_ties_use_utf16_order_independent_of_input_order() {
    for (a, b) in [("a", "b"), ("😀", "\u{e000}")] {
        for (first, second, winner) in [(a, b, 1), (b, a, 0)] {
            let mut m = manifest(json!([item(first, 2), item(second, 2), item("older", 1)]));
            assert_eq!(m.inspect(winner, None), Ok(Inspection::Inspect));
            assert_eq!(m.inspect(1 - winner, None), Ok(Inspection::Supersede));
            assert_eq!(m.inspect(2, None), Ok(Inspection::Supersede));
        }
    }
}

#[test]
fn recovery_and_applied_owners_compete_but_excluded_entries_do_not() {
    for flag in ["contextOnly", "applied"] {
        let mut winner = item("b", 2);
        winner[flag] = json!(true);
        let mut excluded = item("excluded", 4);
        excluded["excluded"] = json!(true);
        let mut ordinary = item("ordinary", 3);
        ordinary["managedLive"] = json!(false);
        let mut m = manifest(json!([winner, item("a", 1), ordinary, excluded]));
        assert_eq!(m.lookups(), [3, 1, 2]);
        assert_eq!(m.inspect(3, None), Ok(Inspection::Skip));
        assert_eq!(m.inspect(1, None), Ok(Inspection::Supersede));
        assert_eq!(m.inspect(2, Some(3)), Ok(Inspection::Rollback));
    }
}

#[test]
fn deferred_suffix_delays_rollback_and_reservations_never_override_deletes() {
    let mut first = item("first", 1);
    first["managedLive"] = json!(false);
    let mut stale = item("stale", 2);
    stale["managedLive"] = json!(false);
    let mut deleted = item("deleted", 3);
    deleted["deleted"] = json!(true);
    let mut m = manifest(json!([first, stale, deleted]));
    assert_eq!(m.inspect(0, Some(2)), Ok(Inspection::CheckMerge));
    assert_eq!(m.inspect(1, Some(3)), Ok(Inspection::NoTarget));
    assert_eq!(m.inspect(2, None), Ok(Inspection::Inspect));
    let claims = || {
        vec![
            PathClaim {
                owner: Owner::Tracked {
                    row: owner("outside", "config.json"),
                    moved: false,
                },
                ..claim(0, "first")
            },
            claim(1, "stale"),
            claim(2, "deleted"),
        ]
    };
    for (_, action) in m.plan(claims(), false, None).unwrap() {
        assert_eq!(action.destination(true), Destination::Defer);
    }
    let actions: Vec<_> = m
        .plan(claims(), true, None)
        .unwrap()
        .map(|(_, a)| a)
        .collect();
    assert_eq!(actions[0].destination(false), Destination::Conflict);
    assert_eq!(actions[1].destination(true), Destination::Rollback);
    assert_eq!(actions[2].destination(true), Destination::Delete);
}

#[test]
fn a_late_reservation_uses_the_managed_path_policy() {
    for (managed, expected) in [
        (true, Destination::Supersede),
        (false, Destination::Conflict),
    ] {
        let mut entry = item("entry", 1);
        entry["managedLive"] = json!(managed);
        let mut m = manifest(json!([entry]));
        m.inspect(0, None).unwrap();
        let (_, action) = m
            .plan(vec![claim(0, "entry")], true, None)
            .unwrap()
            .next()
            .unwrap();
        assert_eq!(action.destination(false), Destination::Apply);
        assert_eq!(action.destination(true), expected);
    }
}

#[test]
fn shared_window_dependencies() {
    let cases: Value = serde_json::from_str(crate::test_support::DECISIONS).unwrap();
    for case in cases["pullWindows"].as_array().unwrap() {
        let input = from_value(case["input"].clone()).unwrap();
        assert_eq!(json!(plan_pull(&input, None)), case["expected"]);
    }
}

fn owner(id: &str, path: &str) -> Row {
    Row {
        entry_id: id.into(),
        path: Some(path.into()),
        revision: Some(2),
        blob_id: Some("blob".into()),
        hash: Some("hash".into()),
        ..Row::default()
    }
}
fn plan(id: &str, path: &str) -> Plan {
    Plan {
        item: Entry {
            state: State {
                entry_id: id.into(),
                revision: 2,
                updated_seq: 1,
                updated_at: 0.,
                deleted: false,
                blob_id: Some("blob".into()),
                blob_size: None,
                encrypted_metadata: String::new(),
            },
            metadata: Metadata {
                path: path.into(),
                hash: Some("hash".into()),
            },
            context_only: false,
        },
        placement: Placement::Install,
        existing: None,
        stored: None,
        content: Content::None,
        resolution: Default::default(),
    }
}
fn claim(index: usize, id: &str) -> PathClaim {
    PathClaim {
        index,
        item: plan(id, "config.json").item,
        existing: None,
        owner: Owner::Vacant,
    }
}

fn other(id: &str, path: &str, existing: &str) -> OtherEntry {
    OtherEntry {
        item: plan(id, path).item,
        existing: Some(owner(id, existing)),
    }
}
fn pending() -> Pending {
    Pending {
        created_at: None,
        entry_id: "draft".into(),
        mutation_id: "m".into(),
        op: sync_content::Operation::Upsert,
        base_revision: 0,
        blob_id: None,
        encrypted_metadata: String::new(),
    }
}
fn adopted(path: &str) -> Plan {
    Plan {
        placement: Placement::Adopt {
            alias: false,
            draft: Box::new(Adoption {
                entry: owner("draft", path),
                pending: pending(),
                hash_matches: true,
            }),
        },
        ..plan("remote", path)
    }
}

#[test]
fn transitive_groups_preserve_first_seen_order_and_separate_path_and_entry_keys() {
    let bridge = Plan {
        existing: Some(owner("bridge", "b")),
        ..plan("bridge", "a")
    };
    let groups = group_applications(
        vec![
            plan("1", "a"),
            plan("a", "other"),
            plan("2", "b"),
            bridge,
            plan("3", "c"),
            plan("4", "c"),
        ],
        vec![],
        vec![],
        false,
    );
    let ids: Vec<Vec<_>> = groups
        .iter()
        .map(|g| g.plans.iter().map(|p| p.item.id()).collect())
        .collect();
    assert_eq!(ids, [vec!["1", "2", "bridge"], vec!["a"], vec!["3", "4"]]);
}
#[test]
fn historical_paths_lock_together_without_becoming_file_reads_or_deletes() {
    let tombstone = Plan {
        placement: Placement::Remove,
        existing: Some(owner("gone", "live")),
        ..plan("gone", "historical")
    };
    let replacement = Plan {
        placement: Placement::Supersede {
            owner: owner("old", "historical"),
            movement: None,
        },
        ..plan("new", "claimed")
    };
    let groups = group_applications(
        vec![tombstone, replacement],
        vec![other("old", "historical", "claimed")],
        vec![other("skip", "elsewhere", "historical")],
        false,
    );
    assert_eq!(groups.len(), 1);
    let g = &groups[0];
    assert_eq!(g.dependencies.entries, ["gone", "new", "old", "skip"]);
    assert_eq!(
        g.dependencies.paths,
        ["live", "historical", "claimed", "elsewhere"]
    );
    assert_eq!(g.snapshot, ["live", "claimed"]);
    assert_eq!(g.remove, ["live"]);
    assert!(g.retire.is_empty());
}
#[test]
fn adoption_can_skip_a_write_only_if_cleanup_will_leave_the_file_in_place() {
    let mut p = adopted("note.md");
    p.existing = Some(owner("remote", "Note.md"));
    p.content = p.content_for(false);
    let g = group_applications(
        vec![p.clone()],
        vec![other("old", "note.md", "obsolete.md")],
        vec![],
        false,
    );
    assert_eq!(g[0].remove, ["Note.md"]);
    assert_eq!(g[0].retire, ["obsolete.md"]);
    assert!(g[0].plans[0].cache_base());
    assert_eq!(g[0].plans[0].content, Content::Download);
    let Placement::Adopt { alias, .. } = &mut p.placement else {
        unreachable!()
    };
    *alias = true;
    p.content = p.content_for(false);
    let g = group_applications(vec![p], vec![], vec![], false);
    assert!(g[0].remove.is_empty());
    assert!(g[0].plans[0].cache_base());
    assert_eq!(g[0].plans[0].content, Content::Adopt);
}
#[test]
fn incomplete_live_content_is_rejected_and_legacy_deletes_have_no_identity() {
    let mut entry = plan("note", "note.md").item;
    let blob = entry.state.blob_id.take();
    assert!(entry.revision_content().is_err());
    entry.state.blob_id = blob;
    entry.state.deleted = true;
    assert!(entry.revision_content().is_err());
    entry.metadata.hash = None;
    assert_eq!(
        entry.revision_content(),
        Ok(model::RevisionContent::Deleted)
    );
    entry.state.deleted = false;
    assert!(entry.revision_content().is_err());
}

#[test]
fn committed_snapshot_requires_the_same_owner_revision_path_and_content() {
    let mut item = plan("note", "note.md").item;
    let remote = owner("note", "note.md");
    assert_eq!(Some(item.snapshot()), remote.snapshot());
    for stale in [
        Row {
            entry_id: "other".into(),
            ..remote.clone()
        },
        Row {
            revision: None,
            ..remote.clone()
        },
        Row {
            revision: Some(1),
            ..remote.clone()
        },
        Row {
            path: None,
            ..remote.clone()
        },
        Row {
            deleted: true,
            ..remote.clone()
        },
        Row {
            blob_id: None,
            ..remote.clone()
        },
        Row {
            hash: Some("old".into()),
            ..remote.clone()
        },
    ] {
        assert_ne!(Some(item.snapshot()), stale.snapshot());
    }
    // Some historical tombstones authenticated a blob ID even though it
    // cannot authorize content reuse.
    item.state.deleted = true;
    item.metadata.hash = None;
    let deleted = Row {
        deleted: true,
        hash: None,
        ..remote
    };
    assert_eq!(item.state.context().blob_id, deleted.blob_id.as_deref());
    assert!(item.state.context().blob_id.is_some());
    assert_eq!(item.snapshot().content.blob_id, None);
    assert_eq!(Some(item.snapshot()), deleted.snapshot());
    let stored = Row {
        blob_id: None,
        ..deleted
    };
    assert_eq!(Some(item.snapshot()), stored.snapshot());
    item.state.blob_id = None;
    assert_eq!(Some(item.snapshot()), stored.snapshot());
}

#[test]
fn reuse_requires_matching_clean_local_and_remote_versions() {
    let mut p = plan("note", "note.md");
    let version = owner("note", "note.md");
    p.stored = Some(StoredEntry {
        remote: Some(version.clone()),
        local: Some(version),
        dirty: None,
        base: Base {
            hash: None,
            blob_id: None,
        },
    });
    assert_eq!(p.content_for(false), Content::Reuse);
    assert_eq!(p.content_for(true), Content::Download);
    let changes: &[fn(&mut StoredEntry)] = &[
        |s| s.dirty = Some(pending()),
        |s| s.remote.as_mut().unwrap().entry_id = "different".into(),
        |s| s.local.as_mut().unwrap().entry_id = "different".into(),
        |s| s.remote.as_mut().unwrap().path = Some("renamed".into()),
        |s| s.local.as_mut().unwrap().deleted = true,
        |s| s.remote.as_mut().unwrap().revision = Some(1),
        |s| s.local.as_mut().unwrap().hash = Some("old".into()),
        |s| s.remote.as_mut().unwrap().blob_id = Some("other".into()),
        |s| s.local.as_mut().unwrap().path = Some("old.md".into()),
        |s| s.remote.as_mut().unwrap().deleted = true,
        |s| s.local = None,
    ];
    for change in changes {
        let mut stale = p.clone();
        change(stale.stored.as_mut().unwrap());
        assert_eq!(stale.content_for(false), Content::Download);
    }
    let binary = adopted("image.png");
    assert_eq!(binary.content_for(false), Content::Adopt);
    assert_eq!(binary.content_for(true), Content::Download);
    p.placement = Placement::Remove;
    assert_eq!(p.content_for(false), Content::None);
}

#[test]
fn unknown_and_unsafe_stored_lengths_cannot_become_zero_byte_files() {
    use sync_content::blob::StoredBytes;
    let mut state = plan("note", "note.md").item.state;
    state.blob_size = None;
    assert_eq!(state.stored_bytes(), Ok(None));
    state.blob_size = Some(4_294_967_313.);
    assert_eq!(state.stored_bytes(), Ok(Some(StoredBytes(4_294_967_313))));
    for invalid in [
        -1.,
        1.25,
        f64::NAN,
        f64::INFINITY,
        (sync_platform::MAX_SAFE_INTEGER + 1) as f64,
    ] {
        state.blob_size = Some(invalid);
        assert!(state.stored_bytes().is_err());
    }
}
