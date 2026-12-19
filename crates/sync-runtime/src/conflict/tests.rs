use super::{Attempt::*, *};
use serde_json::{Value, from_value, json};

#[test]
fn unknown_conflict_settings_preserve_a_copy() {
    assert!(matches!(
        conflict_policy("prefer-remote"),
        Policy::PreferRemote
    ));
    for value in ["conflict-copy", "", "unknown"] {
        assert!(matches!(conflict_policy(value), Policy::ConflictCopy));
    }
}

fn conflict() -> Value {
    json!({
        "pending":{"entryId":"a","op":"upsert","path":"a.MD","hash":"h"},
        "incoming":{"entryId":"a","deleted":false,"path":"a.MD","finalPath":"a.MD","hash":"h"},
        "source":{"localPath":"a.MD","baseBlobId":"b","baseHash":"base"}
    })
}

fn attempts(value: Value) -> Vec<Attempt> {
    pending_attempts(from_value(value).unwrap())
}

#[test]
fn verify_disk_before_merging_and_never_merge_across_owners() {
    let mut c = conflict();
    assert_eq!(attempts(c.clone()), [VerifyFile, Merge]);
    c["pending"]["hash"] = json!("different");
    assert_eq!(attempts(c.clone()), [Merge]);
    c["pending"]["entryId"] = json!("other");
    assert!(attempts(c).is_empty());
    let mut c = conflict();
    c["incoming"]["finalPath"] = json!("other.md");
    assert!(attempts(c).is_empty());
}

#[test]
fn verification_does_not_require_a_merge_base() {
    for key in ["localPath", "baseBlobId", "baseHash"] {
        let mut c = conflict();
        c["source"][key] = Value::Null;
        assert_eq!(attempts(c), [VerifyFile]);
    }
    let mut c = conflict();
    c["source"] = Value::Null;
    assert_eq!(attempts(c), [VerifyFile]);
    let mut c = conflict();
    c["incoming"]["hash"] = Value::Null;
    c["pending"]["hash"] = Value::Null;
    assert!(attempts(c).is_empty());
    for path in ["image.png", "Folder/.md", "README"] {
        let mut c = conflict();
        c["pending"]["path"] = json!(path);
        c["incoming"]["finalPath"] = json!(path);
        c["source"]["localPath"] = json!(path);
        assert_eq!(attempts(c), [VerifyFile]);
    }
}

#[test]
fn only_matching_tombstones_are_accepted() {
    let mut c = conflict();
    c["pending"]["op"] = json!("delete");
    assert!(attempts(c.clone()).is_empty());
    c["incoming"]["deleted"] = json!(true);
    c["incoming"]["finalPath"] = Value::Null;
    assert_eq!(attempts(c.clone()), [AcceptDelete]);
    c["incoming"]["path"] = json!("old.md");
    assert!(attempts(c).is_empty());
}

#[test]
fn fallback_only_copies_upserts_under_copy_policy() {
    assert!(Policy::ConflictCopy.preserve_copy(true));
    assert!(!Policy::ConflictCopy.preserve_copy(false));
    assert!(!Policy::PreferRemote.preserve_copy(true));
}

#[test]
fn invalid_utf8_never_reaches_even_the_exact_match_fast_path() {
    for inputs in [[255, 1, 1], [1, 255, 1], [1, 1, 255]] {
        let [a, b, c] = inputs;
        assert_eq!(merge_bytes(&[a], &[b], &[c]), Err(MergeFailure::Conflict));
    }
    assert_eq!(merge_bytes(b"note", b"", b"note"), Ok(vec![]));
    let bom = b"\xef\xbb\xbf";
    assert_eq!(merge_bytes(b"", bom, b""), Ok(bom.to_vec()));
}
