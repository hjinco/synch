use super::*;
use crate::{Executor, app_data::AppData};
use serde_json::Value;
use sync_resources::memory::{ResourceLimits, ResourceProfile};
use sync_runtime::runtime::DrainMode;

async fn open(
    root: &std::path::Path,
    executor: &Executor,
    name: &str,
    budget: Option<ByteBudget<Vec<u8>, Error>>,
) -> Result<Run> {
    let data = AppData::at(&root.join("state"))?;
    let path = root.join(name);
    std::fs::create_dir(&path)?;
    let (replica, store) = data.connect(&path, "https://server", "vault")?;
    let access = Access::new(
        "https://server".into(),
        "vault".into(),
        replica.id().to_string(),
        Zeroizing::new("token".into()),
    )?;
    let tasks = executor.tasks(Error::closed, Error::congested);
    let key = Zeroizing::new(vec![0; 32]);
    match budget {
        Some(budget) => {
            Run::open_with_budget(store, access, key, tasks, Default::default(), None, budget).await
        }
        None => Run::open(store, access, key, tasks).await,
    }
}

#[tokio::test]
async fn default_cli_session_uses_adaptive_scheduling() -> Result<()> {
    let root = tempfile::tempdir()?;
    let run = open(root.path(), &Executor::default(), "cli", None).await?;
    let budget = &run.live.budget;
    assert!(budget.resource_limits().is_some() && budget.measure_scan());
    assert!(!budget.planning_reads().adaptive);
    let snapshot = budget.scheduling_snapshot().unwrap();
    assert_eq!(snapshot.limits.bytes, memory::limits().bytes);
    assert_eq!(snapshot.targets.http_requests, 12);
    assert_eq!(snapshot.limits.http_requests, 32);
    assert_eq!(snapshot.targets.disk_reads, 8);
    assert_eq!(
        snapshot.targets.cpu_jobs,
        std::thread::available_parallelism().map_or(1, |n| n.get() as u64)
    );
    run.dispose(DrainMode::Skip).await
}

#[tokio::test]
async fn admission_matches_wasm_and_stays_local_to_the_session() -> Result<()> {
    let root = tempfile::tempdir()?;
    let executor = Executor::default();
    let legacy = || ByteBudget::new(None, invalid);
    let run = open(root.path(), &executor, "first", Some(legacy()?)).await?;
    let independent = open(root.path(), &executor, "second", Some(legacy()?)).await?;
    let budget = &run.live.budget;
    drop(budget.request_bounded(100).await?); // Preparation is outside the sample.
    assert_eq!(run.admission_metrics(), None);
    run.enable_admission_metrics();
    independent.enable_admission_metrics();
    let peer = run.clone();
    let first = budget.request_bounded(7).await?;
    peer.enable_admission_metrics();
    let second = peer.live.budget.request_bounded(3).await?;
    let buffers = (first.hold(7)?, second.hold(3)?);
    let head = budget.request_bounded(512 * 1024 * 1024);
    let next = budget.request_bounded(1);
    budget.cancel(invalid("private path.md"));
    assert!(head.await.is_err() && next.await.is_err());
    drop((first, second, buffers));

    let expected: Value = serde_json::from_str(include_str!(
        "../../../../packages/sync-runtime/tests/fixtures/admission.json"
    ))?;
    assert_eq!(serde_json::to_value(peer.admission_metrics())?, expected);
    assert_eq!(
        independent.admission_metrics(),
        Some(AdmissionMetrics::default())
    );
    run.dispose(DrainMode::Skip).await?;
    independent.dispose(DrainMode::Skip).await
}

#[tokio::test]
async fn opening_another_session_does_not_add_capacity_or_reset_admission() -> Result<()> {
    let root = tempfile::tempdir()?;
    let executor = Executor::default();
    let caps = ResourceLimits {
        bytes: 10,
        protected_bytes: 3,
        cpu_jobs: 1,
        ..Default::default()
    };
    let budget = ByteBudget::adaptive(
        ResourceProfile::Cli,
        None,
        caps,
        Default::default(),
        invalid,
    )?;
    let first = open(root.path(), &executor, "first", Some(budget.clone())).await?;
    first.enable_admission_metrics();
    let held = first.live.budget.request_bounded(10).await?;
    let second = open(root.path(), &executor, "second", Some(budget.clone())).await?;
    let cache = second.live.retry_cache()?;
    assert_eq!(cache.budget().resource_limits(), budget.resource_limits());
    assert_eq!(cache.budget().resource_limits().unwrap().cpu_jobs, 1);
    assert!(cache.budget().request_bounded(11).await.is_err());
    let pending = cache.budget().request(1.);
    assert_eq!(budget.pending(), 1);
    assert_eq!(budget.usage().reserved, 10.);
    drop(held);
    drop(pending.await?);
    first.dispose(DrainMode::Skip).await?;
    drop(second.live.budget.request_bounded(10).await?);
    let metrics = second.admission_metrics().unwrap();
    assert_eq!(
        (metrics.peak_charged, metrics.grants, metrics.waits),
        (10., 3, 1)
    );
    second.dispose(DrainMode::Skip).await?;
    budget.check()
}

#[tokio::test]
async fn stage_permits_are_shared_but_disposal_only_revokes_this_session() -> Result<()> {
    use sync_resources::memory::{Priority, Purpose, Stage, Work};
    let root = tempfile::tempdir()?;
    let executor = Executor::default();
    let budget = ByteBudget::adaptive(
        ResourceProfile::Cli,
        None,
        ResourceLimits {
            cpu_jobs: 1,
            ..Default::default()
        },
        Default::default(),
        invalid,
    )?;
    let first = open(root.path(), &executor, "first", Some(budget.clone())).await?;
    let second = open(root.path(), &executor, "second", Some(budget.clone())).await?;
    let a = first.live.stages.as_ref().unwrap();
    let b = second.live.stages.as_ref().unwrap();
    let work = Work {
        priority: Priority::Attachment,
        purpose: Purpose::Other,
        stage: Stage::Cpu,
        bytes: 10,
    };
    let active = b.request(0, work).await?;
    let stale = a.request(0, work);
    let peer = b.request(0, work);
    assert_eq!(budget.pending(), 2);
    first.clone().dispose(DrainMode::Skip).await?;
    assert_eq!(a.generation(), None);
    assert_eq!(budget.pending(), 1);
    assert!(stale.await.is_err());
    drop(active);
    assert_eq!(budget.pending(), 0);
    drop(peer.await?);
    assert_eq!(budget.usage().reserved, 0.);
    second.dispose(DrainMode::Skip).await
}

#[tokio::test]
async fn scan_and_watcher_share_a_digest_window_and_cancel_queued_work() -> Result<()> {
    use sync_resources::memory::LocalStages;
    use sync_runtime::{
        local::{
            events::{FileRead, Observer},
            reconcile::{FileSource, Scan},
        },
        session::ScanHost,
    };
    let root = tempfile::tempdir()?;
    let executor = Executor::default();
    let budget = ByteBudget::adaptive(
        ResourceProfile::Cli,
        None,
        ResourceLimits {
            disk_reads: 1,
            ..Default::default()
        },
        Default::default(),
        invalid,
    )?;
    let run = open(root.path(), &executor, "files", Some(budget.clone())).await?;
    std::fs::write(
        root.path().join("files/note.md"),
        vec![1; Vault::DIGEST_WINDOW * 3],
    )?;
    run.enable_admission_metrics();
    let (_, list) = run.prepare_listing(run.store.clone())?;
    let listing = list().await?;
    let file = listing.files(FileSource::Vault, 0, 1).await?.pop().unwrap();
    let hash = listing.hash(&(), &file).await?;
    let watcher = local::LocalIo {
        run: run.clone(),
        store: run.store.clone(),
        source: file.path.clone(),
        edits: run.edit_protocol().await?,
        stages: LocalStages::new(run.live.stages.as_ref(), local::now),
    };
    let reservation = watcher.reserve(0.).await?;
    let FileRead::Ready(content) = watcher.read_file(&reservation).await? else {
        panic!("missing content")
    };
    assert_eq!(content.hash, hash);
    drop(reservation);
    let metrics = run.admission_metrics().unwrap();
    assert_eq!(metrics.peak_charged, Vault::DIGEST_WINDOW as f64);
    let local = metrics.local.unwrap();
    assert_eq!(local.scan_files, 1);
    assert_eq!(local.scan_bytes, (Vault::DIGEST_WINDOW * 3) as u64);
    assert!(local.scan_read_ms >= 0. && local.scan_digest_ms >= 0.);
    let times = metrics.stage_timings.unwrap();
    assert_eq!((times.disk.calls, times.read_and_hash.calls), (1, 2));

    std::fs::write(root.path().join("files/restored.md"), "restored")?;
    assert!(matches!(
        listing.lookup("restored.md").await,
        Err(Error::StaleLocal)
    ));
    assert!(listing.lookup("missing.md").await?.is_none());
    let hold = budget.request_hash(1).await?;
    let mut scan = Box::pin(list());
    // Listing resolves the saved deployment asynchronously before reserving memory.
    tokio::select! {
        _ = &mut scan => panic!("scan bypassed the held reservation"),
        _ = async { while budget.pending() == 0 { tokio::task::yield_now().await; } } => {}
        _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => panic!("scan never queued"),
    }
    assert_eq!(budget.pending(), 1);
    run.live.stages.as_ref().unwrap().invalidate();
    assert!(scan.await.is_err());
    assert!(listing.hash(&(), &file).await.is_err());
    drop(hold);
    assert!(budget.is_idle());
    drop(list);
    run.dispose(DrainMode::Skip).await
}
