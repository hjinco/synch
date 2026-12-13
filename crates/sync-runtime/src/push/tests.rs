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
        mutation["metadataHash"] = if mutation["op"] == "delete" {
            Value::Null
        } else {
            json!("h")
        };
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
    let mut invalid: prepare::Input = input("note:bad.md", delete.clone());
    invalid.metadata_hash = Some("h".into());
    assert!(inspect(&invalid).is_err());
    assert_eq!(
        inspect(&input("note:bad.md", delete)).unwrap(),
        Action::Delete
    );
    assert_eq!(
        inspect(&input("folder/note.MD", mutation())).unwrap(),
        Action::Upload(UploadPlan {
            path: "folder/note.MD",
            identity: sync_content::ContentIdentity::whole_v2(Some("b"), Some("h")).unwrap(),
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
            identity: sync_content::ContentIdentity::whole_v2(Some("new"), Some("h")).unwrap(),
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
fn skipping_upload_requires_the_entire_committed_identity() {
    for (field, value) in [
        ("op", json!("delete")),
        ("baseRevision", json!(0)),
        ("baseBlobId", json!("other")),
        ("baseHash", json!("other")),
        ("baseBlobId", Value::Null),
        ("baseHash", Value::Null),
    ] {
        let mut m = mutation();
        m[field] = value;
        assert!(!from_value::<Mutation>(m).unwrap().references_base());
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

#[test]
fn keeping_a_local_content_id_only_skips_upload_for_the_committed_base() {
    use crate::{
        local_fixture::{Log, row},
        mutation::{self, Edit},
        test_support::run_immediate,
    };
    let base = row("e", "old.md", Some(3));
    let local = mutation::Row {
        blob_id: Some("uncommitted".into()),
        ..base.clone()
    };
    for (previous, expected_id, reuse) in
        [(None, "blob-e", true), (Some(&local), "uncommitted", false)]
    {
        let io = Log::default();
        let edit = Edit::Upsert {
            local_path: "renamed.md",
            hash: "same",
            previous,
            stat: None,
        };
        let prepared = run_immediate(mutation::prepare(
            &io,
            "e",
            "renamed.md",
            Some(&base),
            edit,
            None,
        ))
        .unwrap();
        assert_eq!(prepared.dirty.mutation_id, "id-1");
        assert_eq!(prepared.local.blob_id.as_deref(), Some(expected_id));
        let mut pending = serde_json::to_value(prepared.dirty).unwrap();
        pending["path"] = json!("renamed.md");
        pending["metadataHash"] = json!("same");
        let input = from_value(pending).unwrap();
        let Action::Upload(plan) = inspect(&input).unwrap() else {
            panic!("expected an upload plan")
        };
        assert_eq!(plan.identity.blob_id(), expected_id);
        assert_eq!(plan.reuse_base, reuse);
    }
}
