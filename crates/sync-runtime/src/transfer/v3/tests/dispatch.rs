use super::super::dispatch::*;
use super::{Id, KeyVersion, id};
use crate::execution::mutation::receipt_valid;
use sync_content::{ContentRef, Operation};
use sync_vault_store::{
    BlockedRow, PushWrite, Record, RemoteRow, RevisionInfo, StateRow, Status, UploadPhase,
};

const PATH: &str = "draft.md";
const WIRE: &str = "sealed edit";

// Construct the same pending create with and without a restart journal.
// A journal without a phase predates the sending/committing distinction.
fn create(phase: Option<UploadPhase>) -> (StateRow, RemoteRow) {
    let info = Box::new(RevisionInfo {
        metadata_key_version: KeyVersion::MIN,
        content_key_version: Some(KeyVersion::MIN),
        content_ref: Some(ContentRef::Block(id(3))),
        length: Some(4),
    });
    let hash = "ab".repeat(32);
    let record = Record {
        local_known: true,
        local_path: Some(PATH.into()),
        local_deleted: false,
        local_v3: Some(info.clone()),
        local_hash: Some(hash.clone()),
        dirty: true,
        pending_mutation_id: Some(id(4).to_string()),
        pending_op: Some(Operation::Upsert),
        pending_status: Some(Status::Pending),
        pending_base_revision: Some(0),
        pending_v3: Some(info.clone()),
        pending_hash: Some(hash.clone()),
        pending_encrypted_metadata: Some(WIRE.into()),
        pending_created_at: Some(100.),
        ..Record::empty(id(2).to_string())
    };
    let state = record.state();
    let state = match phase {
        Some(phase) => PushWrite::upload(None, state.into(), phase, id(1)).1,
        None => state,
    };
    let row = RemoteRow {
        entry_id: record.entry_id,
        path: Some(PATH.into()),
        revision: 1,
        v3: Some(info),
        hash: Some(hash),
        blob_id: None,
        deleted: false,
        updated_at: 200.,
    };
    (state, row)
}

fn refresh(before: BeforeRefresh) -> Decision {
    Decision::Refresh {
        entry: id(2),
        path: PATH.into(),
        before,
    }
}

#[test]
fn a_later_head_is_ambiguous_only_if_commit_was_possible() {
    use BeforeRefresh::{Queued, RecoverReceipt, Reopen};
    use UploadPhase::{Committing, Planning, Sending};
    for (phase, later) in [
        (Some(Planning), Queued),
        (Some(Sending), Reopen),
        (Some(Committing), RecoverReceipt),
        (None, RecoverReceipt),
    ] {
        let (state, mut row) = create(phase);
        let original = state.clone();
        let decide = |head: &RemoteRow, wire: &str, marked| {
            decide(&state, id(1), head, wire, |entry| marked && entry == id(2)).unwrap()
        };
        assert_eq!(decide(&row, WIRE, false), Decision::Continue);
        let queued = phase == Some(Planning);
        if queued {
            // An interrupted scan has never dispatched, even if the remote
            // envelope equals the one it was preparing to send.
            assert_eq!(decide(&row, WIRE, true), refresh(Queued));
        }
        assert_eq!(
            decide(&row, "other", false),
            if queued {
                Decision::Continue
            } else {
                refresh(Reopen)
            }
        );
        row.revision += 1;
        assert_eq!(decide(&row, "other", true), refresh(later));
        assert_eq!(decide(&row, WIRE, true), refresh(later));
        assert_eq!(state, original);
    }
}

#[test]
fn mismatched_upload_binding_defers_before_reading_markers() {
    let (mut state, row) = create(Some(UploadPhase::Planning));
    let decision = |s: &StateRow, vault: Id| {
        decide(s, vault, &row, WIRE, |_| panic!("unexpected marker lookup")).unwrap()
    };
    assert_eq!(decision(&state, id(5)), Decision::Defer);
    state.local.as_mut().unwrap().path = Some("another.md".into());
    assert_eq!(decision(&state, id(1)), Decision::Defer);
}

#[test]
fn v2_path_blocks_still_require_upgrade_before_refresh() {
    let (mut state, row) = create(None);
    let decision = |s: &StateRow| {
        decide(s, id(1), &row, "other", |_| {
            panic!("unexpected marker lookup")
        })
        .unwrap()
    };
    state.dirty.as_mut().unwrap().blocked = Some(BlockedRow {
        status: Status::Blocked,
        blocked_reason: Some("incompatible_path".into()),
    });
    assert_eq!(decision(&state), Decision::Continue);

    let pending = state.dirty.as_mut().unwrap();
    pending.v3 = None;
    pending.blob_id = Some(id(3).to_string());
    let local = state.local.as_mut().unwrap();
    local.v3 = None;
    local.blob_id = pending.blob_id.clone();
    assert_eq!(decision(&state), Decision::Upgrade { entry: id(2) });
}

#[test]
fn reusing_the_same_root_only_proves_a_metadata_change_on_rename() {
    let (mut state, row) = create(None);
    let mut info = row.v3.unwrap();
    state.base.v3 = Some(info.clone());
    state.base.path = Some(PATH.into());
    assert!(!metadata_only(&state, &info));
    state.base.path = Some("old.md".into());
    assert!(metadata_only(&state, &info));
    info.content_ref = Some(ContentRef::Block(id(5)));
    assert!(!metadata_only(&state, &info));
}

#[test]
fn only_the_exact_successor_of_a_dispatched_edit_can_be_an_echo() {
    let (state, row) = create(Some(UploadPhase::Committing));
    let mut pending = state.dirty.unwrap();
    assert!(possible_echo(&pending, &row));
    assert!(matches_echo(&pending, &row, WIRE));
    assert!(!matches_echo(&pending, &row, "different"));
    let changes: &[fn(&mut RemoteRow)] = &[
        |r| r.entry_id = id(9).to_string(),
        |r| r.deleted = true,
        |r| r.hash = None,
        |r| r.v3.as_mut().unwrap().length = Some(5),
        |r| r.revision += 1,
    ];
    for change in changes {
        let mut different = row.clone();
        change(&mut different);
        assert!(!matches_echo(&pending, &different, WIRE));
    }
    pending.reopen();
    assert!(!possible_echo(&pending, &row));
    assert!(!matches_echo(&pending, &row, WIRE));
}

#[test]
fn a_competing_root_proves_rejection_only_at_the_next_revision() {
    let (state, _) = create(None);
    let mut pending = state.dirty.unwrap();
    let same = ContentRef::Block(id(3));
    let other = ContentRef::Block(id(4));
    assert!(!can_merge(&pending, 1, same));
    assert!(can_merge(&pending, 1, other));
    assert!(!can_merge(&pending, 2, other));
    pending.reopen();
    assert!(can_merge(&pending, 2, same));
}

#[test]
fn replay_window_excludes_clock_rollback_and_exact_expiry() {
    assert!(!receipt_valid(100., 99.));
    assert!(receipt_valid(100., 100.));
    assert!(receipt_valid(100., 86_400_099.));
    assert!(!receipt_valid(100., 86_400_100.));
    assert!(!receipt_valid(f64::NAN, 100.));
}

#[test]
fn only_a_confirmed_install_can_skip_an_edit_of_the_current_revision() {
    use crate::execution::observation::installation;
    use sync_core::installation::Install;
    let (mut state, row) = create(Some(UploadPhase::Committing));
    assert_eq!(
        installation(Some(&state), &row, WIRE),
        Ok(Install::Acknowledge)
    );
    assert!(installation(Some(&state), &row, "other").is_err());
    state.remote = Some(row.clone());
    state.base.revision = row.revision;
    state.base.v3.clone_from(&row.v3);
    state.base.hash.clone_from(&row.hash);
    let pending = state.dirty.as_mut().unwrap();
    pending.base_revision = row.revision;
    pending.base_v3.clone_from(&row.v3);
    pending.base_hash.clone_from(&row.hash);
    assert_eq!(
        installation(Some(&state), &row, "other"),
        Ok(Install::Installed)
    );
    let mut different = row.clone();
    different.v3.as_mut().unwrap().content_ref = Some(ContentRef::Block(id(9)));
    assert!(installation(Some(&state), &different, "other").is_err());
}

#[test]
fn a_transfer_journal_never_becomes_a_metadata_proof_on_a_rename() {
    use crate::execution::observation::outgoing;
    use sync_core::publication::{Proof, Work};
    let (mut state, row) = create(None);
    state.base.path = Some("before.md".into());
    state.base.deleted = false;
    state.base.revision = 1;
    state.base.v3 = row.v3;
    state.base.hash = row.hash;
    let pending = state.dirty.as_mut().unwrap();
    pending.base_revision = 1;
    pending.base_v3.clone_from(&state.base.v3);
    pending.base_hash.clone_from(&state.base.hash);
    let (_, journal) = PushWrite::upload(None, state.into(), UploadPhase::Committing, id(1));
    assert!(matches!(
        outgoing(&journal, id(1)),
        Ok(Work::Resolve(_, Proof::Transfer))
    ));
}

#[test]
fn previewing_a_reopen_keeps_the_same_edit_guards_without_consuming_the_receipt() {
    use UploadPhase::{Committing, Planning, Sending};
    for phase in [None, Some(Planning), Some(Sending), Some(Committing)] {
        for variant in 0..5 {
            let (mut state, _) = create(phase);
            match variant {
                0 => (),
                1 => state.local = None,
                2 => state.local.as_mut().unwrap().hash = Some("cd".repeat(32)),
                3 => state.base.hash = Some("ef".repeat(32)),
                _ => {
                    state.dirty.as_mut().unwrap().blocked = Some(BlockedRow {
                        status: Status::Blocked,
                        blocked_reason: Some("incompatible_path".into()),
                    })
                }
            }
            let original = state.clone();
            let mut queued = state.clone();
            queued.dirty.as_mut().unwrap().reopen();
            let preview = state.editable_after_reopen(KeyVersion::MIN);
            assert_eq!(preview, queued.editable_v3(KeyVersion::MIN));
            assert_eq!(preview, variant == 0);
            assert_eq!(state, original);
        }
    }
}
