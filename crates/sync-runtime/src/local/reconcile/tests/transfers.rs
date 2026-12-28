use super::*;
use crate::execution::coordinator::Coordinator;
use std::rc::Rc;
use sync_vault_store::{
    Dirty, EditPolicy, Lookup, Plan, Record, Tables, Update,
    fixture::{Memory, block_on},
};

#[derive(Default)]
pub(super) struct Reads {
    store: Rc<Memory<()>>,
    sizes: RefCell<Vec<usize>>,
    after_first: Option<Box<dyn Fn()>>,
}

impl Tables for Reads {
    type Error = String;

    async fn read(&self, lookups: &[Lookup]) -> std::result::Result<Vec<Vec<Record>>, String> {
        let result = self.store.read(lookups).await?;
        self.sizes.borrow_mut().push(lookups.len());
        if self.sizes.borrow().len() == 1
            && let Some(change) = &self.after_first
        {
            change();
        }
        Ok(result)
    }

    async fn transact(&self, _: Plan) -> std::result::Result<bool, String> {
        unreachable!()
    }
    async fn upload_part(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> std::result::Result<Option<String>, String> {
        unreachable!()
    }
    async fn write_upload_part(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: Option<&str>,
        _: &str,
    ) -> std::result::Result<bool, String> {
        unreachable!()
    }
}

// Stage v2 edits that have never reached the transport. The compact scan
// only knows they are dirty. The transfer query must recover the markers.
fn queued(paths: &[&str]) -> Vault {
    let reads = Reads::default();
    let updates = paths.iter().map(|&path| Update {
        entry_id: path.into(),
        local: Some(row(path, path, None)),
        dirty: Some(Dirty {
            pending: sync_vault_store::Pending {
                entry_id: path.into(),
                ..pending(Operation::Upsert, path)
            },
            mutation_id: format!("queued-{path}"),
            base_v3: None,
            base_blob_id: None,
            base_hash: None,
            created_at: 1.,
            blocked: None,
        }),
        ..Default::default()
    });
    let op = Op::reconcile(
        updates,
        EditPolicy {
            track_v2: true,
            key_version: crate::VAULT_KEY_VERSION,
        },
    );
    assert!(block_on(sync_vault_store::run(&*reads.store, op)).unwrap());
    let entries = paths
        .iter()
        .map(|path| reads.store.get(path).unwrap().reconcile_state().into())
        .collect();
    let mut v = vault(paths, entries);
    v.transfers = Some(reads);
    v
}

#[test]
fn a_recovery_change_reselects_the_next_batch_without_shifting_missing_rows() {
    let mut v = queued(&["a.md", "b.md", "c.md", "missing.md"]);
    let reads = v.transfers.as_mut().unwrap();
    block_on(sync_vault_store::run(
        &*reads.store,
        Op::Delete("missing.md".into()),
    ))
    .unwrap();
    let coordinator = Coordinator::default();
    coordinator.deferred_recovery(HashSet::from(["c.md".into()]));
    let during_read = coordinator.clone();
    reads.after_first = Some(Box::new(move || {
        during_read.deferred_recovery(HashSet::from(["b.md".into()]));
    }));
    // Force a stat refresh for each editable row to expose its file handle.
    for (_, mtime) in &mut v.files {
        *mtime += 1.;
    }
    let result = block_on(attempt(
        &v,
        &v,
        options(&v),
        coordinator.watch(),
        || Ok(()),
        || {},
    ))
    .unwrap();
    assert_eq!(result.files_scanned, 2);
    assert_eq!(*v.reads.borrow(), [0, 2]);
    assert!(result.queued_deletes.is_empty());
    assert_eq!(v.transfers.unwrap().sizes.into_inner(), [3, 2]);
}

#[test]
fn a_legacy_delete_await_invalidates_prefetched_transfer_markers() {
    let mut v = queued(&["deleted.md", "sending.md"]);
    let reads = v.transfers.as_mut().unwrap();
    v.entries[0].dirty = Some(pending(Operation::Delete, "deleted.md"));
    block_on(sync_vault_store::run(
        &*reads.store,
        Op::Delete("deleted.md".into()),
    ))
    .unwrap();
    let during_read = reads.store.clone();
    reads.after_first = Some(Box::new(move || {
        // The queued marker no longer belongs to the replacement mutation.
        sync_vault_store::fixture::apply(
            &during_read,
            serde_json::json!({
                "markDirty":{"mutation":sync_vault_store::fixture::mutation("sending.md")}
            }),
        )
        .unwrap();
    }));
    let result = run(&v);
    assert_eq!(result.files_scanned, 0);
    assert!(result.queued_deletes.is_empty());
    assert!(v.log.updates.borrow().is_empty());
    assert_eq!(v.transfers.unwrap().sizes.into_inner(), [1, 1]);
}

#[test]
fn consecutive_legacy_deletes_only_read_each_transfer_once() {
    let mut v = queued(&["a.md", "b.md", "c.md", "d.md"]);
    let reads = v.transfers.as_mut().unwrap();
    for e in &mut v.entries {
        e.dirty = Some(pending(Operation::Delete, &e.entry_id));
        block_on(sync_vault_store::run(
            &*reads.store,
            Op::Delete(e.entry_id.clone()),
        ))
        .unwrap();
    }
    let result = run(&v);
    assert_eq!(result.files_scanned, 0);
    assert!(result.queued_deletes.is_empty());
    assert_eq!(v.transfers.unwrap().sizes.into_inner(), [1, 1, 1, 1]);
}
