//! Keep scan requests and move evidence together across socket changes.
//! Only a successful scan of the latest request may retire its evidence.
use super::{Coordinator, Key, Watch, moves};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};
use sync_content::v3::Id;

#[derive(Default)]
pub(super) struct Scans {
    // The last completed journal pass can leave an excluded install or
    // merge in place even when the entry's other path is included.
    deferred_recovery: HashSet<String>,
    // Keep the destination attached to its owner through the receipt
    // rescan, even when the published name has been reused.
    pub(super) deferred_moves: HashMap<String, moves::DeferredMove>,
    pub(super) journal: moves::journal::Journal,
    // An explicit watcher can arrive after a scan recorded a create
    // and a deletion. Keep each candidate only while the draft is pending.
    scanned_moves: HashMap<String, ScannedMove>,
    pub(super) rescan: Rescan,
}

#[derive(Default)]
pub(super) struct Rescan {
    request: Option<Rc<()>>,
    // Multiple moves can target the same name before the next scan.
    // Older receipts must not replace a newer edit's digest.
    unclaimed: HashMap<String, HashSet<String>>,
}

impl Rescan {
    pub(super) fn request(&mut self) {
        self.request = Some(Rc::new(()));
    }

    pub(super) fn record(&mut self, path: String, hash: String) {
        self.unclaimed.entry(path).or_default().insert(hash);
        self.request();
    }

    pub(super) fn forget(&mut self, path: &str) {
        self.unclaimed.remove(path);
    }

    pub(super) fn contains(&self, path: &str, hash: &str) -> bool {
        self.unclaimed
            .get(path)
            .is_some_and(|digests| digests.contains(hash))
    }
}

pub(crate) struct ScannedMove {
    pub(crate) draft: String,
    pub(crate) path: String,
    pub(crate) hash: String,
    pub(crate) deletion: Id,
}

impl Coordinator {
    pub(crate) fn scanned_deletion(&self, draft: &str, path: &str, hash: &str) -> Option<Id> {
        let state = self.0.scans.borrow();
        let candidate = state.scanned_moves.get(draft)?;
        (candidate.path == path && candidate.hash == hash).then_some(candidate.deletion)
    }

    pub(crate) fn deferred_recovery(&self, ids: HashSet<String>) {
        self.0.scans.borrow_mut().deferred_recovery = ids;
    }

    pub(crate) fn recovery_pending(&self, id: &str) -> bool {
        self.0.scans.borrow().deferred_recovery.contains(id)
    }

    pub(crate) fn request_rescan(&self) {
        self.0.scans.borrow_mut().rescan.request();
    }

    // A scan overlapping a store write can still see the old claims.
    // Publish the request once the write finishes or gets cancelled.
    pub(crate) fn rescan_after_write(&self) -> impl Drop + '_ {
        crate::execution::OnDrop(|| self.request_rescan())
    }

    pub(crate) fn rescan_path(&self, path: &str, hash: &str) {
        self.0
            .scans
            .borrow_mut()
            .rescan
            .record(path.to_owned(), hash.to_owned());
    }

    pub(crate) async fn rescan_if_needed<E>(
        &self,
        scan: impl AsyncFnOnce() -> Result<(), E>,
    ) -> Result<bool, E> {
        let Some(request) = self.0.scans.borrow().rescan.request.clone() else {
            return Ok(false);
        };
        scan().await?;
        let mut state = self.0.scans.borrow_mut();
        if state
            .rescan
            .request
            .as_ref()
            .is_some_and(|r| Rc::ptr_eq(r, &request))
        {
            state.rescan = Rescan::default();
            state.deferred_moves.retain(|_, m| m.waiting);
        }
        Ok(true)
    }
}

impl Watch {
    pub(crate) fn remember_move(&self, edit: ScannedMove) {
        self.coordinator
            .0
            .scans
            .borrow_mut()
            .scanned_moves
            .insert(edit.draft.clone(), edit);
    }

    pub(crate) fn retain_moves<'a>(&self, drafts: impl Iterator<Item = &'a str>) {
        let mut state = self.coordinator.0.scans.borrow_mut();
        let moves = &mut state.scanned_moves;
        if moves.is_empty() {
            return;
        }
        let live: HashSet<_> = drafts.filter(|id| moves.contains_key(*id)).collect();
        let changed = self.changed.borrow();
        moves.retain(|id, _| {
            live.contains(id.as_str()) || changed.contains(&Key::Entry(id.clone()))
        });
    }

    pub(crate) fn recovery_pending(&self, id: &str) -> bool {
        self.coordinator.recovery_pending(id)
    }
}
