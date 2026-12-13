use super::prepare::{Action, UploadPlan, inspect};
use super::*;
use serde_json::{Value, from_value, json};

fn mutation() -> Value {
    json!({"op":"upsert","baseRevision":1,"blobId":"b","baseBlobId":"b","hash":"h","baseHash":"h"})
}

#[test]
fn upload_checks_portability_and_selects_merge_bases_before_io() {
    let input = |path: &str, mut mutation: Value| {
        mutation["entryId"] = json!("e");
        mutation["mutationId"] = json!("m");
        mutation["metadataHash"] = json!("h");
        mutation["path"] = json!(path);
        from_value(mutation).unwrap()
    };
    assert_eq!(
        inspect(&input("note:bad.md", mutation())).unwrap(),
        Action::Block(blocked::UploadBlock::IncompatiblePath)
    );
    let mut delete = mutation();
    delete["op"] = json!("delete");
    delete["blobId"] = Value::Null;
    delete["hash"] = Value::Null;
    assert_eq!(
        inspect(&input("note:bad.md", delete)).unwrap(),
        Action::Delete
    );
    assert_eq!(
        inspect(&input("folder/note.MD", mutation())).unwrap(),
        Action::Upload(UploadPlan {
            path: "folder/note.MD",
            blob_id: "b",
            hash: "h",
            reuse_base: true,
            retain_ciphertext: true,
        })
    );
    let mut changed = mutation();
    changed["blobId"] = json!("new");
    assert_eq!(
        inspect(&input("image.png", changed)).unwrap(),
        Action::Upload(UploadPlan {
            path: "image.png",
            blob_id: "new",
            hash: "h",
            reuse_base: false,
            retain_ciphertext: false,
        })
    );
    for (field, value) in [
        ("hash", json!("other")),
        ("hash", json!("")),
        ("hash", Value::Null),
        ("blobId", Value::Null),
        ("blobId", json!("")),
    ] {
        let mut invalid = mutation();
        invalid[field] = value;
        assert!(inspect(&input("image.png", invalid)).is_err());
    }
}

#[test]
fn missing_uploads_are_forgotten_but_only_reused_bases_get_a_new_id() {
    for code in ["blob_not_found", "blob_not_staged"] {
        let mut input = json!({"mutation":mutation(),"code":code});
        assert_eq!(
            rejection(from_value(input.clone()).unwrap()),
            Rejection::ReplaceBase
        );
        input["mutation"]["baseRevision"] = json!(0);
        assert_eq!(
            rejection(from_value(input).unwrap()),
            Rejection::ForgetAndFail
        );
    }
}

#[test]
fn only_comparable_unequal_revisions_can_trigger_stale_or_conflict_handling() {
    for (expected, received, action) in [
        (Some(2_u64), Some(1_u64), Rejection::Stale),
        (Some(1), Some(1 << 33), Rejection::Conflict),
        (Some(1), Some(1), Rejection::Fail),
        (None, Some(1), Rejection::Fail),
        (Some(2), None, Rejection::Fail),
    ] {
        assert_eq!(
            rejection(RejectionInput {
                mutation: from_value(mutation()).unwrap(),
                code: "stale_revision".into(),
                expected,
                received
            }),
            action
        );
    }
}
