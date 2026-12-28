use super::super::dispatch::*;
use super::{KeyVersion, id};
use crate::execution::mutation::receipt_valid;
use sync_content::{ContentRef, Operation};
use sync_vault_store::{BlockedRow, Record, RemoteRow, RevisionInfo, StateRow, Status};

const PATH: &str = "draft.md";
const WIRE: &str = "sealed edit";

fn create() -> (StateRow, RemoteRow) {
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
        pending_mutation_id: Some(id(4).to_string()),
        pending_op: Some(Operation::Upsert),
        pending_status: Some(Status::Pending),
        pending_v3: Some(info.clone()),
        pending_hash: Some(hash.clone()),
        pending_encrypted_metadata: Some(WIRE.into()),
        pending_created_at: Some(100.),
        ..Record::empty(id(2).to_string())
    };
    let state = record.state();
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

#[test]
fn v2_path_blocks_still_require_upgrade_before_refresh() {
    let (mut state, row) = create();
    let decision =
        |s: &StateRow| decide(s, &row, "other", |_| panic!("unexpected marker lookup")).unwrap();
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
    let (mut state, row) = create();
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
    let (state, row) = create();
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
    let (state, _) = create();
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
    let (mut state, row) = create();
    assert_eq!(
        installation(Some(&state), &row, WIRE, |_, _, _, _| {}),
        Ok(Install::Acknowledge)
    );
    assert!(installation(Some(&state), &row, "other", |_, _, _, _| {}).is_err());
    state.remote = Some(row.clone());
    state.base.revision = row.revision;
    state.base.v3.clone_from(&row.v3);
    state.base.hash.clone_from(&row.hash);
    let pending = state.dirty.as_mut().unwrap();
    pending.base_revision = row.revision;
    pending.base_v3.clone_from(&row.v3);
    pending.base_hash.clone_from(&row.hash);
    assert_eq!(
        installation(Some(&state), &row, "other", |_, _, _, _| {}),
        Ok(Install::Installed)
    );
    let mut different = row.clone();
    different.v3.as_mut().unwrap().content_ref = Some(ContentRef::Block(id(9)));
    assert!(installation(Some(&state), &different, "other", |_, _, _, _| {}).is_err());
}

#[test]
fn previewing_a_reopen_keeps_the_same_edit_guards_without_consuming_the_receipt() {
    for variant in 0..5 {
        let (mut state, _) = create();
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
