use super::*;
use serde_json::{Value, json};

fn scan(files: Value, missing: Value) -> Reconcile {
    let mut run = Reconcile::new(serde_json::from_value(missing).unwrap());
    run.add_files(serde_json::from_value(files).unwrap());
    run
}

fn file(path: &str) -> Value {
    json!({"path":path,"stat":{"mtime":10.25,"size":5},"pendingDelete":false})
}

fn local(path: &str) -> Value {
    json!({"path":path,"hash":"same","deleted":false,"localMtime":10.25,"localSize":5})
}

fn missing(id: &str, revision: u64) -> Value {
    json!({"local":{"entryId":id,"path":"old.md","hash":"same"},
           "base":{"revision":revision,"deleted":false,"blobId":"blob"}})
}

#[test]
fn hash_requests_keep_scan_order_and_skip_only_unchanged_live_files() {
    let mut original = file("a.md");
    original["existing"] = local("a.md");
    let mut changed = original.clone();
    changed["stat"]["mtime"] = json!(10.5);
    let mut moved = original.clone();
    moved["path"] = json!("b.md");
    let mut pending = original.clone();
    pending["pendingDelete"] = json!(true);
    let mut deleted = original.clone();
    deleted["existing"]["deleted"] = json!(true);
    let mut run = Reconcile::new(vec![]);
    assert_eq!(
        run.add_files(serde_json::from_value(json!([original, changed])).unwrap()),
        [1]
    );
    assert_eq!(
        run.add_files(serde_json::from_value(json!([moved, pending, deleted])).unwrap()),
        [0, 1, 2]
    );
    assert!(run.plan(&[]).is_err());
    let actions = run.plan(&vec!["same".into(); 4]).unwrap();
    assert_eq!(actions[0], Action::Refresh { file: 0 });
    for (file, action) in actions.into_iter().enumerate().skip(1) {
        assert_eq!(
            action,
            Action::Upsert {
                file,
                rename: None,
                require_base_blob: false
            }
        );
    }
}

#[test]
fn preserves_owners_and_consumes_equal_hashes_in_scan_order() {
    let mut owned = file("owned.md");
    owned["base"] = json!({"revision":1,"deleted":false});
    let mut removed = missing("removed", 1);
    removed["local"]["hash"] = Value::Null;
    let mut draft = missing("draft", 0);
    draft["local"]["hash"] = Value::Null;
    let run = scan(
        json!([owned, file("new.md"), file("new.png"), file("other.md")]),
        json!([missing("first", 1), missing("second", 1), removed, draft]),
    );
    assert_eq!(
        run.plan(&vec!["same".into(); 4]).unwrap(),
        [
            Action::Upsert {
                file: 0,
                rename: None,
                require_base_blob: false
            },
            Action::Upsert {
                file: 1,
                rename: Some(0),
                require_base_blob: true
            },
            Action::Upsert {
                file: 2,
                rename: Some(1),
                require_base_blob: false
            },
            Action::Upsert {
                file: 3,
                rename: None,
                require_base_blob: false
            },
            Action::Delete { missing: 2 },
            Action::Forget { missing: 3 },
        ]
    );
}

#[test]
fn local_only_rename_keeps_its_identity_without_a_merge_base() {
    let run = scan(
        json!([file("new.md")]),
        json!([{"local":{"entryId":"a","path":"old.md","hash":"abc"}}]),
    );
    assert_eq!(
        run.plan(&["abc".into()]).unwrap(),
        [Action::Upsert {
            file: 0,
            rename: Some(0),
            require_base_blob: false
        }]
    );
}

fn moved(id: &str, from: &str, to: &str, excluded: bool) -> Value {
    json!({"entryId":id,"excluded":excluded,"local":local(to),
           "remote":{"path":from,"revision":1,"deleted":false}})
}

fn restore(entries: Value) -> Vec<Restore> {
    restore_baselines(&serde_json::from_value::<Vec<BaselineEntry>>(entries).unwrap())
}

#[test]
fn restores_displaced_owners_once_even_when_paths_swap() {
    let entries = json!([
        moved("a", "a.md", "b.md", true),
        moved("b", "b.md", "a.md", false),
        moved("c", "c.md", "d.md", false)
    ]);
    assert_eq!(
        restore(entries),
        [
            Restore {
                index: 0,
                delete_entry: false
            },
            Restore {
                index: 1,
                delete_entry: false
            }
        ]
    );
}

#[test]
fn forgets_local_only_owners_and_ignores_deleted_paths() {
    let a = moved("a", "a.md", "other.md", true);
    let mut b = moved("b", "b.md", "a.md", false);
    b["remote"]["revision"] = json!(0);
    let mut deleted = moved("c", "c.md", "a.md", false);
    deleted["local"]["deleted"] = json!(true);
    assert_eq!(
        restore(json!([a, a, b, deleted])),
        [
            Restore {
                index: 0,
                delete_entry: false
            },
            Restore {
                index: 2,
                delete_entry: true
            }
        ]
    );
}
