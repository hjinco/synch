use super::*;
use crate::runtime::activity::{Host, Kind, Snapshot};

#[derive(Default)]
struct Reports {
    events: RefCell<Vec<Snapshot>>,
    reads: Cell<usize>,
    gate: Gate,
    fail: Cell<bool>,
}

impl Host<Rc<Vault>> for Reports {
    type Error = String;
    async fn counts(&self, vault: &Rc<Vault>) -> Result<store::Progress> {
        self.reads.set(self.reads.get() + 1);
        let counts = store::count(
            store::read_checked(vault.disk.tables(), &[store::Lookup::All])
                .await?
                .iter()
                .flatten(),
        );
        self.gate.wait().await;
        if self.fail.get() {
            return Err("counts failed".into());
        }
        Ok(counts)
    }
    fn publish(&self, snapshot: Snapshot) -> Result<()> {
        self.events.borrow_mut().push(snapshot);
        Ok(())
    }
}

fn progress(completed_entries: usize) -> Progress {
    Progress {
        total_known: true,
        completed_entries,
        total_entries: 5,
    }
}

fn baseline() -> Snapshot {
    Snapshot::Vault(store::Progress::default())
}

#[test]
fn overlapping_transfers_hand_off_before_local_work_releases_vault_counts() {
    let d = Device::new(Vault::record_plans(vec![]), 0);
    let engine = &d.engine;
    let host = Reports::default();
    let gate = Gate::default();
    gate.close();
    let mut local = Box::pin(engine.activity(&host, Kind::Local, async |_| {
        gate.wait().await;
        Ok(())
    }));
    let mut pull = Box::pin(engine.activity(&host, Kind::Pull, async |id| {
        engine.report_progress(&host, id, progress(1))?;
        gate.wait().await;
        Ok(())
    }));
    let mut push = Box::pin(engine.activity(&host, Kind::Push, async |id| {
        engine.report_progress(&host, id, progress(2))?;
        engine.report_progress(&host, id, progress(3))?;
        gate.wait().await;
        Ok(())
    }));
    assert!(local.as_mut().now_or_never().is_none());
    assert!(pull.as_mut().now_or_never().is_none());
    assert!(push.as_mut().now_or_never().is_none());
    gate.open();
    pull.now_or_never().unwrap().unwrap();
    push.now_or_never().unwrap().unwrap();
    assert_eq!(host.reads.get(), 0);
    local.now_or_never().unwrap().unwrap();
    assert_eq!(
        host.events.take(),
        [
            Snapshot::Transfer {
                direction: Kind::Pull,
                progress: progress(1)
            },
            Snapshot::Transfer {
                direction: Kind::Push,
                progress: progress(3)
            },
            baseline()
        ]
    );
}

#[test]
fn reattachment_retires_transfer_reports_without_superseding_new_counts() {
    let d = Device::new(Vault::record_plans(vec![]), 0);
    let engine = &d.engine;
    let host = Reports::default();
    let gate = Gate::default();
    gate.close();
    let mut old = Box::pin(engine.activity(&host, Kind::Push, async |id| {
        gate.wait().await;
        engine.report_progress(&host, id, progress(4))
    }));
    assert!(old.as_mut().now_or_never().is_none());
    let store = engine.detach_store().unwrap();
    engine.set_store(store, Default::default());
    host.gate.close();
    let mut counts = Box::pin(engine.refresh_progress(&host));
    assert!(counts.as_mut().now_or_never().is_none());
    gate.open();
    old.now_or_never().unwrap().unwrap();
    assert!(host.events.borrow().is_empty());
    host.gate.open();
    counts.now_or_never().unwrap().unwrap();
    assert_eq!(host.reads.get(), 1);
    assert_eq!(host.events.take(), [baseline()]);
}

#[test]
fn only_the_latest_idle_read_can_publish_or_return_a_count_error() {
    for reattach in [false, true] {
        let d = Device::new(Vault::record_plans(vec![]), 0);
        let host = Reports::default();
        host.gate.close();
        let mut old = Box::pin(d.engine.refresh_progress(&host));
        assert!(old.as_mut().now_or_never().is_none());
        host.gate.open();
        if reattach {
            d.engine.detach_store();
        } else {
            d.engine
                .refresh_progress(&host)
                .now_or_never()
                .unwrap()
                .unwrap();
        }
        host.fail.set(true);
        old.now_or_never().unwrap().unwrap();
        assert_eq!(
            host.events.take(),
            if reattach { vec![] } else { vec![baseline()] }
        );
    }
}

#[test]
fn dropping_suspended_work_releases_progress_without_reviving_a_stale_read() {
    let d = Device::new(Vault::record_plans(vec![]), 0);
    let host = Reports::default();
    host.gate.close();
    let mut old = Box::pin(d.engine.refresh_progress(&host));
    assert!(old.as_mut().now_or_never().is_none());
    let cancelled = d.engine.activity(&host, Kind::Pull, async |_| {
        std::future::pending::<Result<()>>().await
    });
    assert!(cancelled.now_or_never().is_none());
    host.gate.open();
    old.now_or_never().unwrap().unwrap();
    assert!(host.events.borrow().is_empty());
    d.engine
        .refresh_progress(&host)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(host.events.take(), [baseline()]);
}

#[test]
fn reporting_failure_preserves_the_work_error_and_allows_retry() {
    let d = Device::new(Vault::record_plans(vec![]), 0);
    let host = Reports::default();
    host.fail.set(true);
    let result = d
        .engine
        .activity(&host, Kind::Local, async |_| {
            Err::<(), _>("scan failed".into())
        })
        .now_or_never()
        .unwrap();
    assert_eq!(result.unwrap_err(), "scan failed");
    assert_eq!(host.reads.get(), 1);
    host.fail.set(false);
    d.engine
        .activity(&host, Kind::Local, async |_| Ok(()))
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(host.events.take(), [baseline()]);
}

#[test]
fn retired_transfer_cannot_report_as_or_finish_the_new_transfer() {
    let d = Device::new(Vault::record_plans(vec![]), 0);
    let engine = &d.engine;
    let host = Reports::default();
    let gate = Gate::default();
    gate.close();
    let mut old = Box::pin(engine.activity(&host, Kind::Pull, async |id| {
        gate.wait().await;
        engine.report_progress(&host, id, progress(4))
    }));
    assert!(old.as_mut().now_or_never().is_none());
    let coordinator = engine.coordinator().unwrap();
    let store = engine.detach_store().unwrap();
    engine.set_store(store.clone(), coordinator.clone());
    let mut current = Box::pin(engine.activity(&host, Kind::Push, async |id| {
        engine.report_progress(&host, id, progress(1))?;
        gate.wait().await;
        engine.report_progress(&host, id, progress(2))
    }));
    assert!(current.as_mut().now_or_never().is_none());
    // Setting the already attached store again keeps its active transfer.
    engine.set_store(store, coordinator);
    gate.open();
    old.now_or_never().unwrap().unwrap();
    current.now_or_never().unwrap().unwrap();
    assert_eq!(
        host.events.take(),
        [
            Snapshot::Transfer {
                direction: Kind::Push,
                progress: progress(1)
            },
            Snapshot::Transfer {
                direction: Kind::Push,
                progress: progress(2)
            },
            baseline()
        ]
    );
}

#[test]
fn counts_that_finish_after_shutdown_never_reach_the_application() {
    let (device, _) = pair();
    let engine = device.engine.clone();
    let host = Reports::default();
    host.gate.close();
    let mut refresh = Box::pin(engine.refresh_progress(&host));
    assert!(refresh.as_mut().now_or_never().is_none());
    let executor = sync_native::Executor::default();
    let transfers = sync_resources::transfer::Driver::new(executor.tasks(|| "closed", |_| false));
    engine
        .clone()
        .shutdown(device, transfers, async || Ok(()))
        .now_or_never()
        .unwrap()
        .unwrap();
    host.gate.open();
    refresh.now_or_never().unwrap().unwrap();
    assert!(host.events.borrow().is_empty());
}
