use super::*;
use crate::operations::local::{history_mutation_with, queue_scan_with};
use std::pin::pin;

fn start_scan(host: Rc<Host>) -> Result<impl Future<Output = Result<ScanResult>>> {
    queue_scan_with(host, async |host, _| host.scan_files().await)
}

impl Host {
    async fn scan_files(&self) -> Result<reconcile::Summary> {
        self.events.borrow_mut().push("scan");
        if self.fail_scan.get() {
            return Err("scan failed");
        }
        Ok(reconcile::Summary {
            files_scanned: 4,
            files_queued_for_upsert: 2,
            queued_deletes: vec!["old.md".into()],
            ..Default::default()
        })
    }
}

impl LocalHost for Rc<Host> {
    type FileStore = ();
    fn attachment(&self) -> Option<Attachment<()>> {
        Some(Attachment {
            store: (),
            state: Default::default(),
            watch: self.ops.scheduler.watch_store(),
        })
    }
    async fn replay_files(&self, _: &Attachment<()>) -> Result<()> {
        self.events.borrow_mut().push("recover");
        Ok(())
    }
    fn invalid(message: &'static str) -> Self::Error {
        message
    }
    async fn local_activity<T>(&self, work: impl AsyncFnOnce() -> Result<T>) -> Result<T> {
        self.events.borrow_mut().push("activity");
        work().await
    }
    fn scanning(&self, active: bool) -> Result<()> {
        if active {
            assert!(
                self.ops.scheduler.local.busy(),
                "reserve before notifying the host"
            );
        }
        self.events
            .borrow_mut()
            .push(if active { "start" } else { "finish" });
        if self.fail_status.get() {
            return Err("status failed");
        }
        Ok(())
    }

    fn deleted(&self, paths: Vec<String>) -> Result<()> {
        assert_eq!(paths, ["old.md"]);
        self.events.borrow_mut().push("deleted");
        Ok(())
    }
}

#[test]
fn barrier_waits_only_for_earlier_work_and_rename_claims_before_recovery() {
    let host = Rc::new(Host::default());
    assert!(host.ops.local_barrier().is_none());
    let scan = start_scan(host.clone()).unwrap();
    let mut barrier = pin!(host.ops.local_barrier().unwrap());
    let mut rename = pin!(host.clone().local(true, async |h| {
        h.events.borrow_mut().push("rename");
        Ok(())
    }));
    assert!(rename.as_mut().now_or_never().is_none());
    assert!(barrier.as_mut().now_or_never().is_none());
    let result = scan.now_or_never().unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        serde_json::json!({
            "filesScanned":4,"filesQueuedForUpsert":2,"filesQueuedForDelete":1
        })
    );
    assert_eq!(barrier.now_or_never(), Some(()));
    assert_eq!(rename.now_or_never(), Some(Ok(())));
    assert_eq!(
        host.events.take(),
        [
            "start", "recover", "activity", "scan", "deleted", "finish", "activity", "rename",
            "recover"
        ]
    );
}

#[test]
fn canceled_or_rejected_scans_release_the_queue() {
    let host = Rc::new(Host::default());
    let blocker = host.ops.scheduler.local.reserve();
    let mut scan = Box::pin(start_scan(host.clone()).unwrap());
    assert!(scan.as_mut().now_or_never().is_none());
    drop(scan);
    drop(blocker);
    assert_eq!(host.events.take(), ["start", "finish"]);
    assert!(!host.ops.scheduler.local.busy());
    host.fail_status.set(true);
    assert!(start_scan(host.clone()).is_err());
    assert!(!host.ops.scheduler.local.busy());
}

#[test]
fn failed_scan_finishes_reporting_without_masking_the_original_error() {
    let host = Rc::new(Host::default());
    let scan = start_scan(host.clone()).unwrap();
    host.fail_scan.set(true);
    host.fail_status.set(true);
    assert_eq!(scan.now_or_never().unwrap().err(), Some("scan failed"));
    assert_eq!(
        host.events.take(),
        ["start", "recover", "activity", "scan", "finish"]
    );
}

#[test]
fn queued_work_cannot_recover_or_edit_a_replacement_store() {
    let host = Rc::new(Host::default());
    let edit = host.clone().local(false, async |_| Ok(()));
    host.ops.change_store();
    assert_eq!(edit.now_or_never(), Some(Err("store changed")));
    assert!(host.events.take().is_empty());
}

#[test]
fn history_keeps_the_store_that_requested_the_scan() {
    let host = Rc::new(Host::default());
    host.ops.invalidate();
    host.detach_during_scan.set(true);
    let result = history_mutation_with(host.clone(), async || host.scan().await, async |_| Ok(()))
        .now_or_never();
    assert_eq!(result, Some(Err("store changed")));
    assert_eq!(host.scans.get(), 1);
    assert!(host.events.take().is_empty());
}

#[test]
fn history_rechecks_shutdown_and_rules_after_waiting_for_local_work() {
    for shutdown in [false, true] {
        let host = Rc::new(Host::default());
        let blocker = host.ops.scheduler.local.reserve();
        let mut write = pin!(history_mutation_with(
            host.clone(),
            async || host.scan().await,
            async |_| Ok(())
        ));
        assert!(write.as_mut().now_or_never().is_none());
        let error = if shutdown {
            host.ops.scheduler.schedule.borrow_mut().dispose();
            "Sync runtime is disposed."
        } else {
            host.ops.invalidate();
            "rules changed"
        };
        drop(blocker);
        assert_eq!(write.now_or_never(), Some(Err(error)));
    }
}
