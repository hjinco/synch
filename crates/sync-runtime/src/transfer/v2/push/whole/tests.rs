use super::prepare::{Action, UploadPlan, inspect};
use super::*;
use crate::transfer::v2::push::{blocked, commit::Action as Repair};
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
        Action::Block(blocked::Reason::IncompatiblePath)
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

pub(in crate::transfer::v2::push) fn request(id: &str) -> Value {
    json!({"mutationId":id,"entryId":id,"op":"upsert","baseRevision":3,
        "hash":"h","baseHash":"h","blobId":id,"baseBlobId":id})
}

pub(in crate::transfer::v2::push) fn publication(value: Value) -> Publication {
    let request: Box<Request> = from_value(value).unwrap();
    let ready = (request.mutation.op == Operation::Upsert).then(|| ReadyContent {
        mutation_id: request.mutation_id.clone(),
        entry_id: request.entry_id.clone(),
        base_revision: request.mutation.base_revision,
        reference: ContentRef::WholeV2(request.mutation.blob_id.clone().unwrap()),
        hash: request.mutation.hash.clone().unwrap(),
        proof: if request.mutation.references_base() {
            PublicationProof::CommittedBase
        } else {
            PublicationProof::Uploaded
        },
    });
    Publication::new(request, ready).unwrap()
}

#[test]
fn missing_uploads_are_forgotten_but_only_reused_bases_get_a_new_id() {
    for code in ["blob_not_found", "blob_not_staged"] {
        let base = publication(request("b"));
        let rejected = base.reject(code, None, None);
        assert_eq!(rejected.forget, Some("b"));
        assert_eq!(rejected.action, Repair::Replace);
        let mut fresh = request("b");
        fresh["baseRevision"] = json!(0);
        let upload = publication(fresh);
        let rejected = upload.reject(code, None, None);
        assert_eq!(rejected.forget, Some("b"));
        assert_eq!(rejected.action, Repair::Fail);
    }
}

#[test]
fn only_comparable_unequal_revisions_can_trigger_stale_or_conflict_handling() {
    let edit = publication(request("a"));
    let delete =
        publication(json!({"entryId":"a","mutationId":"m","op":"delete","baseRevision":1}));
    for (expected, received, action) in [
        (Some(2_u64), Some(1_u64), Repair::Stale),
        (Some(1), Some(1 << 33), Repair::Copy),
        (Some(1), Some(1), Repair::Fail),
        (None, Some(1), Repair::Fail),
        (Some(2), None, Repair::Fail),
    ] {
        let rejected = edit.reject("stale_revision", expected, received);
        assert_eq!(rejected.action, action);
        assert_eq!(rejected.forget, None);
        let rejected = delete.reject("stale_revision", expected, received);
        assert_eq!(
            rejected.action,
            if action == Repair::Copy {
                Repair::Clear
            } else {
                action
            }
        );
        assert_eq!(rejected.forget, None);
    }
}

#[test]
fn keeping_a_local_content_id_only_skips_upload_for_the_committed_base() {
    use crate::{
        execution::mutation::{self, Edit},
        local_fixture::{Log, row},
        test_support::run_immediate,
    };
    let base = row("e", "old.md", Some(3));
    let local = sync_vault_store::Row {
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
        let prepared = run_immediate(
            mutation::EditIntent {
                entry_id: "e",
                remote_path: "renamed.md",
                base: Some(&base),
                edit,
            }
            .prepare(&io, None),
        )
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

#[test]
fn only_matching_staged_content_can_be_published() {
    let queued = || from_value::<Box<Request>>(request("a")).unwrap();
    let ready = || ReadyContent {
        mutation_id: "a".into(),
        entry_id: "a".into(),
        base_revision: 3,
        reference: ContentRef::WholeV2("a".into()),
        hash: "h".into(),
        proof: PublicationProof::CommittedBase,
    };
    let publication = Publication::new(queued(), Some(ready())).unwrap();
    assert_eq!(
        serde_json::to_value(publication.wire("sealed")).unwrap(),
        json!({
            "mutationId":"a", "entryId":"a", "op":"upsert", "baseRevision":3,
            "blobId":"a", "encryptedMetadata":"sealed"
        })
    );
    assert!(Publication::new(queued(), None).is_err());
    // Matching two empty fields must never count as a verified upload.
    for empty_blob in [true, false] {
        let mut request = queued();
        let mut staged = ready();
        staged.proof = PublicationProof::Uploaded;
        if empty_blob {
            request.mutation.blob_id = Some(String::new());
            staged.reference = ContentRef::WholeV2(String::new());
        } else {
            request.mutation.hash = Some(String::new());
            staged.hash.clear();
        }
        assert!(Publication::new(request, Some(staged)).is_err());
    }
    for stale in [
        ReadyContent {
            reference: ContentRef::Block("a".into()),
            ..ready()
        },
        ReadyContent {
            reference: ContentRef::Manifest("a".into()),
            ..ready()
        },
        ReadyContent {
            entry_id: "other".into(),
            ..ready()
        },
        ReadyContent {
            base_revision: 2,
            ..ready()
        },
        ReadyContent {
            mutation_id: "other".into(),
            ..ready()
        },
        ReadyContent {
            reference: ContentRef::WholeV2("other".into()),
            ..ready()
        },
        ReadyContent {
            hash: "other".into(),
            ..ready()
        },
        ReadyContent {
            proof: PublicationProof::Uploaded,
            ..ready()
        },
    ] {
        assert!(Publication::new(queued(), Some(stale)).is_err());
    }
    let mut new_file = queued();
    new_file.mutation.base_revision = 0;
    assert!(
        Publication::new(
            new_file.clone(),
            Some(ReadyContent {
                base_revision: 0,
                ..ready()
            })
        )
        .is_err()
    );
    assert!(
        Publication::new(
            new_file,
            Some(ReadyContent {
                base_revision: 0,
                proof: PublicationProof::Uploaded,
                ..ready()
            })
        )
        .is_ok()
    );
    let mut delete = queued();
    delete.mutation.op = Operation::Delete;
    delete.mutation.hash = None;
    assert!(Publication::new(delete.clone(), None).is_err());
    delete.mutation.blob_id = None;
    delete.mutation.hash = Some("unexpected".into());
    assert!(Publication::new(delete.clone(), None).is_err());
    delete.mutation.hash = None;
    assert!(Publication::new(delete.clone(), Some(ready())).is_err());
    let delete = Publication::new(delete, None).unwrap();
    assert_eq!(
        serde_json::to_value(delete.wire("sealed")).unwrap()["blobId"],
        Value::Null
    );
}
