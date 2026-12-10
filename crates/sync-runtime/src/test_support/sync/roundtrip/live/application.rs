use super::*;
use crate::application::{ApplicationHost, Event};

impl ApplicationHost<Rc<replica::Server>> for Device {
    async fn failure(&self, error: String, _: &'static str) -> Result<()> {
        self.live.errors.borrow_mut().push(error);
        Ok(())
    }
    fn can_sync(&self) -> bool {
        self.engine.store().is_some()
    }
    async fn scan_files_for_sync(&self) -> Result<operations::ScanResult> {
        self.live.events.borrow_mut().push("scan".into());
        self.live.scanning.wait().await;
        operations::LocalHost::queue_scan(self)?.await
    }
    fn report(&self, event: Event<'_>) -> Result<()> {
        self.live.events.borrow_mut().push(
            serde_json::to_value(event).unwrap()["type"]
                .as_str()
                .unwrap()
                .into(),
        );
        Ok(())
    }
}

#[test]
fn one_shot_reports_before_connecting_and_closes_after_upload() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "from native").await;
        let result = a
            .engine
            .sync_once(&a, |_| {
                assert_eq!(a.live.opens.get(), 0);
                Ok(())
            })
            .await
            .unwrap();
        assert!(result.complete);
        assert_eq!(a.live.opens.get(), 1);
        assert!(a.engine.links.session().is_none());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("from native"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn one_shot_does_not_transfer_after_stop_or_report_pending_work_as_complete() {
    async {
        let (a, _) = pair();
        let result = a
            .engine
            .sync_once(&a, |_| a.engine.stop(&a, true))
            .await
            .unwrap();
        assert!(!result.complete);
        assert_eq!(a.live.opens.get(), 0);
        a.edit(PATH, "pending").await;
        a.live.fail_upload.set(Some(UPLOAD_FAILED));
        let result = a.engine.sync_once(&a, |_| Ok(())).await;
        assert!(!result.is_ok_and(|r| r.complete));
        assert!(a.engine.links.session().is_none());
        assert!(a.engine.has_pending_mutations().await.unwrap());
    }
    .now_or_never()
    .unwrap()
}

fn scans(a: &Device) -> usize {
    a.live
        .events
        .borrow()
        .iter()
        .filter(|e| *e == "scan")
        .count()
}

#[test]
fn manual_requests_share_a_scan_unless_the_host_polls_files() {
    for polling in [false, true] {
        async {
            let (a, _) = pair();
            a.live.polling.set(polling);
            a.live.scanning.close();
            let mut start = Box::pin(a.engine.realtime(&a, true, false));
            assert!(start.as_mut().now_or_never().is_none());
            let mut manual = Box::pin(a.engine.realtime(&a, false, true));
            assert!(manual.as_mut().now_or_never().is_none());
            let mut again = Box::pin(a.engine.realtime(&a, false, true));
            assert!(again.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            start.await.unwrap();
            manual.await.unwrap();
            again.await.unwrap();
            assert_eq!(scans(&a), if polling { 2 } else { 1 });
            assert_eq!(a.live.opens.get(), 1);
            assert!(a.engine.links.session().unwrap().watching_storage.get());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn watcher_merges_followups_and_stop_discards_the_queue() {
    for stop in [false, true] {
        async {
            let (a, _) = pair();
            a.live.scanning.close();
            let mut first = Box::pin(a.engine.request_reconcile(&a));
            assert!(first.as_mut().now_or_never().is_none());
            let mut next = Box::pin(a.engine.request_reconcile(&a));
            assert!(next.as_mut().now_or_never().is_none());
            let mut last = Box::pin(a.engine.request_reconcile(&a));
            assert!(last.as_mut().now_or_never().is_none());
            if stop {
                a.engine.stop(&a, true).unwrap();
            }
            let mut drained = Box::pin(a.engine.wait_rescans());
            assert!(drained.as_mut().now_or_never().is_none());
            a.live.scanning.open();
            first.await.unwrap();
            next.await.unwrap();
            last.await.unwrap();
            drained.await;
            assert_eq!(scans(&a), if stop { 1 } else { 2 });
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn stopped_startup_cannot_open_a_connection() {
    async {
        let (a, _) = pair();
        a.live.scanning.close();
        let mut first = Box::pin(a.engine.realtime(&a, true, true));
        assert!(first.as_mut().now_or_never().is_none());
        a.engine.stop(&a, true).unwrap();
        a.live.scanning.open();
        first.await.unwrap();
        assert_eq!(a.live.opens.get(), 0);
    }
    .now_or_never()
    .unwrap()
}
