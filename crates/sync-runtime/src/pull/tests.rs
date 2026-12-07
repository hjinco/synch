use super::*;
use serde_json::{Value, from_value, json};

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
    let targets = json!([
        {"index":0,"ownerId":"outside","moved":false},
        {"index":1,"moved":false},
        {"index":2,"moved":false}
    ]);
    m.plan(from_value(targets.clone()).unwrap(), false).unwrap();
    for i in 0..3 {
        assert_eq!(m.destination(i, true), Ok(Destination::Defer));
    }
    m.plan(from_value(targets).unwrap(), true).unwrap();
    assert_eq!(m.destination(0, false), Ok(Destination::Conflict));
    assert_eq!(m.destination(1, true), Ok(Destination::Rollback));
    assert_eq!(m.destination(2, true), Ok(Destination::Delete));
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
        m.plan(
            from_value(json!([{"index":0,"moved":false}])).unwrap(),
            true,
        )
        .unwrap();
        assert_eq!(m.destination(0, false), Ok(Destination::Apply));
        assert_eq!(m.destination(0, true), Ok(expected));
    }
}

fn owner(id: &str, path: &str) -> Value {
    json!({"entryId":id,"path":path,"deleted":false})
}

fn plan(id: &str, path: &str) -> Value {
    json!({"entryId":id,"path":path,"finalPath":path,"revision":2,"blobId":"blob","hash":"hash","adoptedMatches":false,"moved":false})
}

fn groups(plans: Value, superseded: Value, skipped: Value) -> Vec<Group> {
    group_applications(
        &from_value(json!({
            "readOnly":false,"plans":plans,"superseded":superseded,"skipped":skipped
        }))
        .unwrap(),
    )
}

#[test]
fn transitive_groups_preserve_first_seen_order_and_separate_path_and_entry_keys() {
    let mut bridge = plan("bridge", "a");
    bridge["existing"] = owner("bridge", "b");
    let groups = groups(
        json!([
            plan("1", "a"),
            plan("a", "other"),
            plan("2", "b"),
            bridge,
            plan("3", "c"),
            plan("4", "c")
        ]),
        json!([]),
        json!([]),
    );
    assert_eq!(groups.len(), 3);
    assert_eq!(
        groups[0].plans.iter().map(|p| p.index).collect::<Vec<_>>(),
        [0, 2, 3]
    );
    assert_eq!(
        groups[1].plans.iter().map(|p| p.index).collect::<Vec<_>>(),
        [1]
    );
    assert_eq!(
        groups[2].plans.iter().map(|p| p.index).collect::<Vec<_>>(),
        [4, 5]
    );
}

#[test]
fn historical_paths_lock_together_without_becoming_file_reads_or_deletes() {
    let mut tombstone = plan("gone", "historical");
    tombstone["finalPath"] = Value::Null;
    tombstone["existing"] = owner("gone", "live");
    let mut replacement = plan("new", "claimed");
    replacement["supersededOwner"] = owner("old", "historical");
    let groups = groups(
        json!([tombstone, replacement]),
        json!([{"entryId":"old","path":"historical","existing":owner("old","claimed")}]),
        json!([{"entryId":"skip","path":"elsewhere","existing":owner("skip","historical")}]),
    );
    assert_eq!(groups.len(), 1);
    let g = &groups[0];
    assert_eq!(g.entry_ids, ["gone", "new", "old", "skip"]);
    assert_eq!(g.dirty_entry_ids, ["gone", "new", "old"]);
    assert_eq!(g.paths, ["live", "historical", "claimed", "elsewhere"]);
    assert_eq!(g.snapshot_paths, ["live", "claimed"]);
    assert_eq!(g.remove, [0]);
    assert!(g.retire.is_empty());
}

#[test]
fn adoption_can_skip_a_write_only_if_cleanup_will_leave_the_file_in_place() {
    let mut adopted = plan("remote", "note.md");
    adopted["adopted"] = owner("draft", "note.md");
    adopted["adoptedMatches"] = json!(true);
    adopted["existing"] = owner("remote", "Note.md");
    let old = json!([{"entryId":"old","path":"note.md","existing":owner("old","obsolete.md")}]);
    let g = groups(json!([adopted]), old, json!([]));
    assert_eq!(g[0].remove, [0]);
    assert_eq!(g[0].retire, [0]);
    assert!(g[0].plans[0].cache_base);
    assert_eq!(g[0].plans[0].content, Content::Download);
    adopted["moved"] = json!(true);
    let g = groups(json!([adopted]), json!([]), json!([]));
    assert!(g[0].remove.is_empty());
    assert!(g[0].plans[0].cache_base);
    assert_eq!(g[0].plans[0].content, Content::Adopt);
}

#[test]
fn shared_window_dependencies() {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../packages/sync-runtime/fixtures/decisions.json"
    ))
    .unwrap();
    for case in cases["pullWindows"].as_array().unwrap() {
        let input = from_value(case["input"].clone()).unwrap();
        assert_eq!(json!(plan_pull(&input)), case["expected"]);
    }
}

#[test]
fn reuse_requires_matching_clean_local_and_remote_versions() {
    let mut p = plan("note", "note.md");
    let version =
        json!({"path":"note.md","blobId":"blob","hash":"hash","deleted":false,"revision":2});
    p["stored"] = json!({"dirty":false,"local":version,"remote":version});
    let decide = |p: &Value, read_only| {
        let input =
            from_value(json!({"readOnly":read_only,"plans":[p],"skipped":[],"superseded":[]}))
                .unwrap();
        group_applications(&input).remove(0).plans.remove(0).content
    };
    assert_eq!(decide(&p, false), Content::Reuse);
    assert_eq!(decide(&p, true), Content::Download);
    for (field, value) in [
        ("/stored/dirty", json!(true)),
        ("/stored/remote/revision", json!(1)),
        ("/stored/local/hash", json!("old")),
        ("/stored/remote/blobId", json!("other")),
        ("/stored/local/path", json!("old.md")),
        ("/stored/remote/deleted", json!(true)),
        ("/stored/local", Value::Null),
    ] {
        let mut stale = p.clone();
        *stale.pointer_mut(field).unwrap() = value;
        assert_eq!(decide(&stale, false), Content::Download, "{field}");
    }
    let mut binary = plan("asset", "image.png");
    binary["adopted"] = owner("draft", "image.png");
    binary["adoptedMatches"] = json!(true);
    assert_eq!(decide(&binary, false), Content::Adopt);
    assert_eq!(decide(&binary, true), Content::Download);
    p["finalPath"] = Value::Null;
    assert_eq!(decide(&p, false), Content::None);
}
