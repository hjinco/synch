use super::*;
use crate::application::{ApplicationHost, Event};

impl ApplicationHost<Rc<replica::Server>> for Device {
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
