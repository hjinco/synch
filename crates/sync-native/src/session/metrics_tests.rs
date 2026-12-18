use super::*;
use crate::{Executor, app_data::AppData};
use serde_json::Value;

#[tokio::test]
async fn admission_matches_wasm_and_stays_local_to_the_session() -> Result<()> {
    let root = tempfile::tempdir()?;
    let data = AppData::at(&root.path().join("state"))?;
    let executor = Executor::default();
    let open = async |name: &str| -> Result<Run> {
        let path = root.path().join(name);
        std::fs::create_dir(&path)?;
        let (replica, store) = data.connect(&path, "https://server", "vault")?;
        let access = Access::new(
            "https://server".into(),
            "vault".into(),
            replica.id().to_string(),
            Zeroizing::new("token".into()),
        )?;
        let tasks = executor.tasks(Error::closed, Error::congested);
        Run::open(store, access, Zeroizing::new(vec![0; 32]), tasks).await
    };
    let run = open("first").await?;
    let independent = open("second").await?;
    let budget = &run.live.budget;
    drop(budget.request(100.).await?); // Preparation is outside the sample.
    assert_eq!(run.admission_metrics(), None);
    run.enable_admission_metrics();
    independent.enable_admission_metrics();
    let peer = run.clone();
    let first = budget.request(7.).await?;
    peer.enable_admission_metrics();
    let second = peer.live.budget.request(3.).await?;
    let head = budget.request(sync_platform::MAX_SAFE_INTEGER as f64);
    let next = budget.request(1.);
    budget.cancel(invalid("private path.md"));
    assert!(head.await.is_err() && next.await.is_err());
    drop((first, second));

    let expected: Value = serde_json::from_str(include_str!(
        "../../../../packages/sync-runtime/tests/fixtures/admission.json"
    ))?;
    assert_eq!(serde_json::to_value(peer.admission_metrics())?, expected);
    assert_eq!(
        independent.admission_metrics(),
        Some(AdmissionMetrics::default())
    );
    run.dispose(false).await?;
    independent.dispose(false).await
}
