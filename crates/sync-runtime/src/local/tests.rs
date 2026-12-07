use super::*;
use serde_json::{Value, json};

fn decide(value: Value) -> Action {
    plan_change(serde_json::from_value(value).unwrap())
}

fn edit() -> Value {
    json!({
        "kind":"upsert", "source":"edit", "path":"a.md", "hash":"h",
        "stat":{"mtime":10.25,"size":5},
        "existing":{"path":"a.md","deleted":false,"hash":"h","localMtime":10.25,"localSize":5},
        "base":{"revision":1,"deleted":false,"blobId":"blob"}
    })
}

#[test]
fn identical_edits_refresh_only_changed_stats() {
    let mut change = edit();
    assert_eq!(decide(change.clone()), Action::Ignore);
    change["stat"]["mtime"] = json!(10.5);
    assert_eq!(decide(change.clone()), Action::Refresh);
    change["stat"] = Value::Null;
    assert_eq!(decide(change), Action::Ignore);
}

#[test]
fn matching_content_replaces_a_pending_delete_or_different_edit() {
    let mut change = edit();
    for pending in [
        json!({"op":"delete"}),
        json!({"op":"upsert","hash":"other"}),
    ] {
        change["pending"] = pending;
        assert_eq!(
            decide(change.clone()),
            Action::Upsert {
                require_base_blob: true
            }
        );
    }
    change["pending"] = json!({"op":"upsert","hash":"h"});
    assert_eq!(decide(change), Action::Ignore);
}

#[test]
fn rename_checks_the_destination_and_pull_never_requires_a_base() {
    let mut change = edit();
    change["source"] = json!("rename");
    change["path"] = json!("new.md");
    assert_eq!(
        decide(change.clone()),
        Action::Upsert {
            require_base_blob: true
        }
    );
    change["path"] = json!("new.png");
    assert_eq!(
        decide(change.clone()),
        Action::Upsert {
            require_base_blob: false
        }
    );
    change["source"] = json!("pull");
    change["path"] = json!("a.md");
    change["hash"] = json!("other");
    assert_eq!(
        decide(change.clone()),
        Action::Upsert {
            require_base_blob: false
        }
    );
    change["source"] = json!("edit");
    change["base"] = Value::Null;
    assert_eq!(
        decide(change),
        Action::Upsert {
            require_base_blob: false
        }
    );
}

#[test]
fn only_server_backed_deletes_are_queued() {
    assert_eq!(decide(json!({"kind":"delete","base":null})), Action::Forget);
    for (revision, expected) in [(0, Action::Forget), (1, Action::Delete)] {
        assert_eq!(
            decide(json!({"kind":"delete","base":{"revision":revision,"deleted":false}})),
            expected
        );
    }
}
