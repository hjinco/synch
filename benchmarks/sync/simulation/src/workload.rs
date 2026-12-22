use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cell::RefCell, collections::BTreeMap, future::poll_fn, rc::Rc, task::Poll, time::Instant,
};
use sync_platform::{Crypto, native_crypto::MappedCrypto};
use sync_runtime::{local::events::Change, memory::AdmissionMetrics};
use sync_simulation_host::{Config as HostConfig, Device, Remote, Result, admission, digest};
use zeroize::Zeroizing;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Workload {
    Reopen,
    InitialScan,
    InitialPull,
    InitialPush,
    SinglePush,
    SinglePull,
    Priority,
    Offline,
    Move,
    Resume,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    workload: Workload,
    #[serde(flatten)]
    host: HostConfig,
}

#[derive(Deserialize)]
pub struct Input {
    config: Config,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    size: usize,
    seed: usize,
}

impl Entry {
    // The same deterministic plaintext as fixtures.ts. Real encryption uses
    // a fresh ephemeral vault key and the production nonce source.
    fn bytes(&self, edited: bool) -> Vec<u8> {
        if self.path.ends_with(".bin") {
            return vec![37; self.size];
        }
        let mut bytes = format!("# Note {}\n", self.seed).into_bytes();
        bytes.resize(self.size, if edited { b'y' } else { b'x' });
        bytes
    }
    fn moved(&self) -> String {
        format!(
            "moved/{}",
            self.path.strip_prefix("source/").unwrap_or(&self.path)
        )
    }
}

impl Workload {
    fn changes(self, count: usize) -> usize {
        match self {
            Self::Reopen => 0,
            Self::SinglePush | Self::SinglePull => 1,
            Self::Move => 1000,
            Self::Offline => 100,
            _ => count,
        }
    }
    fn uploads(self) -> bool {
        matches!(
            self,
            Self::InitialPush | Self::SinglePush | Self::Priority | Self::Offline | Self::Move
        )
    }
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.
}

fn percentile<T: Copy + PartialOrd>(values: &[T], pct: usize) -> Option<T> {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    sorted
        .get((sorted.len() * pct).div_ceil(100).checked_sub(1)?)
        .copied()
}

fn populate(device: &Device, entries: &[Entry]) {
    for entry in entries {
        device.vault.put(&entry.path, entry.bytes(false));
    }
}

fn seed(device: &Device, entries: &[Entry]) -> Result<()> {
    populate(device, entries);
    device.clock.run(async {
        device.scan().await?;
        device.drain(true).await
    })
}

fn verify(device: &Device, expected: &BTreeMap<String, String>, scan_only: bool) -> Result<()> {
    let files = device.vault.files.borrow();
    if files.len() != expected.len()
        || files
            .iter()
            .any(|(p, file)| expected.get(p) != Some(&digest(&file.bytes)))
    {
        return Err("Vault path or content mismatch".into());
    }
    if scan_only {
        device.store.verify_scan(expected)
    } else {
        device.store.verify(expected, device.remote.borrow().cursor)
    }
}

fn prepare(input: &Input, key: &[u8]) -> Result<(Device, Option<Device>)> {
    let Input { config, entries } = input;
    let remote = Rc::new(RefCell::new(Remote::default()));
    let device = Device::new(&config.host, remote.clone(), key, 100)?;
    let mut verifier = None;
    match config.workload {
        Workload::InitialScan => populate(&device, entries),
        Workload::InitialPush | Workload::Priority => {
            let count = entries.len()
                - if config.workload == Workload::Priority {
                    20
                } else {
                    0
                };
            populate(&device, &entries[..count]);
            device.clock.run(device.scan())?;
        }
        _ => {
            let install = !matches!(config.workload, Workload::InitialPull | Workload::Resume);
            if entries.iter().all(|entry| entry.path.ends_with(".md")) {
                device.clock.run(async {
                    for entry in entries {
                        device
                            .seed_note(&entry.path, entry.bytes(false), install)
                            .await?;
                    }
                    if install {
                        device.checkpoint().await?;
                    }
                    Ok::<_, sync_simulation_host::Error>(())
                })?;
            } else {
                let writer = Device::new(&config.host, remote, key, 1 << 36)?;
                seed(&writer, entries)?;
                if install {
                    device.clock.run(device.drain(false))?;
                }
            }
            if config.workload == Workload::SinglePull {
                let writer = device.replica(key)?;
                let entry = &entries[0];
                writer.vault.put(&entry.path, entry.bytes(true));
                writer.clock.run(async {
                    writer.observe(&entry.path, Change::Modify).await?;
                    writer.drain(true).await
                })?;
            } else if config.workload.uploads() {
                verifier = Some(device.replica(key)?);
            }
        }
    }
    // The external write/rename precedes the observed sync event. Keep it
    // outside the timer on both backends, including offline batch edits.
    let changed = config.workload.changes(entries.len());
    match config.workload {
        Workload::SinglePush | Workload::Offline => {
            for entry in &entries[..changed] {
                device.vault.put(&entry.path, entry.bytes(true));
            }
        }
        Workload::Move => {
            let mut files = device.vault.files.borrow_mut();
            for entry in &entries[..changed] {
                let file = files.remove(&entry.path).ok_or("Missing source")?;
                if files.insert(entry.moved(), file).is_some() {
                    return Err("Occupied move destination".into());
                }
            }
        }
        _ => {}
    }
    Ok((device.restart(key)?, verifier))
}

async fn priority(device: &Device, entries: &[Entry]) -> Result<()> {
    let background = entries.len() - 20;
    let saves = async {
        for (i, entry) in entries[background..].iter().enumerate() {
            let target = (i + 1) * background / 21;
            poll_fn(|cx| {
                let mut stats = device.stats().borrow_mut();
                if stats.completed.len() - stats.latencies.len() >= target {
                    Poll::Ready(())
                } else {
                    stats.waiter = Some(cx.waker().clone());
                    Poll::Pending
                }
            })
            .await;
            device.vault.put(&entry.path, entry.bytes(false));
            device
                .stats()
                .borrow_mut()
                .edits
                .insert(entry.path.clone(), device.clock.elapsed());
            device.observe(&entry.path, Change::Create).await?;
        }
        Ok::<_, sync_simulation_host::Error>(())
    };
    futures_util::future::try_join(device.drain(true), saves).await?;
    if !device.stats().borrow().edits.is_empty() {
        device.drain(true).await?;
    }
    Ok(())
}

async fn measure(
    device: &Device,
    workload: Workload,
    entries: &[Entry],
    changed: usize,
) -> Result<()> {
    match workload {
        Workload::Reopen | Workload::InitialScan => {
            let scan = device.scan().await?;
            device.stats().borrow_mut().files_scanned = Some(scan.files_scanned);
            if scan.files_scanned != entries.len()
                || scan.files_queued_for_upsert != changed
                || scan.files_queued_for_delete != 0
            {
                return Err("Unexpected scan result".into());
            }
            Ok(())
        }
        Workload::InitialPull | Workload::SinglePull => device.drain(false).await,
        Workload::InitialPush => device.drain(true).await,
        Workload::Priority => priority(device, entries).await,
        Workload::SinglePush => {
            let entry = &entries[0];
            device.observe(&entry.path, Change::Modify).await?;
            device.drain(true).await
        }
        Workload::Offline => {
            let scan = device.scan().await?;
            device.stats().borrow_mut().files_scanned = Some(scan.files_scanned);
            if scan.files_queued_for_upsert != changed {
                return Err("Offline edits missing".into());
            }
            device.drain(true).await
        }
        Workload::Move => {
            for e in &entries[..changed] {
                device
                    .observe(
                        &e.moved(),
                        Change::Rename {
                            old_path: e.path.clone(),
                            from_included: true,
                            has_file: true,
                        },
                    )
                    .await?;
            }
            device.drain(true).await
        }
        Workload::Resume => {
            // A stop can drop callbacks for files already written by a batch.
            // Measure the successful creates across both sessions. The final
            // verification still checks every file, stored revision and cursor.
            device.stats().borrow_mut().track_creates = true;
            let mut pull = Box::pin(device.drain(false));
            poll_fn(|cx| {
                if let Poll::Ready(result) = pull.as_mut().poll(cx) {
                    return Poll::Ready(
                        result.and(Err("Pull finished before interruption".into())),
                    );
                }
                let installed = device.stats().borrow().completed.len();
                if installed >= entries.len() / 3 {
                    device.stats().borrow_mut().interrupted_at = Some(installed);
                    return Poll::Ready(Ok(()));
                }
                Poll::Pending
            })
            .await
        }
    }
}

fn report(
    device: &Device,
    work: Workload,
    total: f64,
    admission: AdmissionMetrics,
) -> Result<Value> {
    let counters = device.stats().borrow();
    let mut metrics = serde_json::to_value(&*counters).unwrap();
    let limit = device.budget.resource_limits().unwrap().bytes;
    if work == Workload::Reopen
        && (counters.read_calls != 0
            || counters.http_requests != 0
            || counters.page_requests != 0
            || !counters.commits.is_empty()
            || counters.write_calls != 0)
    {
        return Err("Clean reopen performed unexpected work".into());
    }
    if work == Workload::Move && counters.uploaded_bytes != 0 {
        return Err("Move retransmitted content".into());
    }
    if work == Workload::Priority && counters.latencies.len() != 20 {
        return Err("Missing foreground completion".into());
    }
    if matches!(work, Workload::SinglePush | Workload::SinglePull) && counters.transfers != [1] {
        return Err("Single edit transferred unrelated content".into());
    }
    let samples = counters.completed.values().copied().collect::<Vec<_>>();
    let attachment = counters
        .completed
        .iter()
        .filter(|(path, _)| !path.ends_with(".md"))
        .map(|(_, time)| *time)
        .min_by(f64::total_cmp);
    let extra = json!({
        "firstAttachmentAppliedMs": attachment,
        "notesBeforeFirstAttachment": attachment.map(|end| counters.notes.iter().filter(|t| **t < end).count()),
        "totalMs": total, "virtualMs": device.clock.elapsed(), "filesApplied": samples.len(),
        "firstNoteAppliedMs": counters.notes.first(), "noteAppliedP95Ms": percentile(&counters.notes,95),
        "fileAppliedP95Ms": percentile(&samples,95), "priorityEdits": counters.latencies.len(),
        "priorityEditP95Ms": percentile(&counters.latencies,95), "transferItemsP50": percentile(&counters.transfers,50),
        "transferItemsP95": percentile(&counters.transfers,95), "commitRequests": counters.commits.len(),
        "commitItemsP95": percentile(&counters.commits,95), "budgetBytes":limit,
    });
    metrics
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let resource = serde_json::to_value(admission).unwrap();
    metrics
        .as_object_mut()
        .unwrap()
        .extend(resource.as_object().unwrap().clone());
    Ok(metrics)
}

pub fn run(mut input: Input) -> Result<Value> {
    // The manifest workload includes synthetic .bin attachments.
    input.config.host.file_rules.include_other_files = true;
    let start = Instant::now();
    let Input { config, entries } = &input;
    let workload = config.workload;
    let changed = workload.changes(entries.len());
    if entries.is_empty()
        || changed > entries.len()
        || (workload == Workload::Priority && entries.len() < 100)
        || (workload == Workload::Resume && entries.len() < 100)
        || !(1..=32).contains(&config.host.concurrency)
        || !(1..=256).contains(&config.host.batch_size)
        || !(1..=64).contains(&config.host.readers)
        || !(32..=1024).contains(&config.host.memory_mib)
    {
        return Err("Invalid simulation parameters".into());
    }
    let mut key = Zeroizing::new(vec![0u8; 32]);
    MappedCrypto::default().random(&mut key)?;
    let (mut device, verifier) = prepare(&input, &key)?;
    device.stats().take();
    device.clock.start();
    device.budget.enable_metrics();
    let preparation = ms(start);
    let started = Instant::now();
    device
        .clock
        .run(measure(&device, workload, entries, changed))?;
    let mut admission = admission::checked(&device)?;
    if workload == Workload::Resume {
        device = device.restart(&key)?;
        device.budget.enable_metrics();
        device.stats().borrow_mut().resumed_at = Some(device.clock.elapsed());
        device.clock.run(device.drain(false))?;
        admission::merge(&mut admission, admission::checked(&device)?);
    }
    let total = ms(started);
    let verification = Instant::now();
    let metrics = report(&device, workload, total, admission)?;
    if !matches!(workload, Workload::InitialScan | Workload::Reopen)
        && metrics["filesApplied"] != changed
    {
        return Err(format!(
            "Expected {changed} file completions, got {}",
            metrics["filesApplied"]
        )
        .into());
    }
    let expected = entries
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let path = if i < changed && workload == Workload::Move {
                e.moved()
            } else {
                e.path.clone()
            };
            let edited = i < changed
                && matches!(
                    workload,
                    Workload::SinglePush | Workload::SinglePull | Workload::Offline
                );
            (path, digest(&e.bytes(edited)))
        })
        .collect();
    verify(&device, &expected, workload == Workload::InitialScan)?;
    if workload.uploads() {
        let reader = match verifier {
            Some(reader) => reader,
            None => Device::new(&config.host, device.remote.clone(), &key, 1 << 38)?,
        };
        reader.clock.run(reader.drain(false))?;
        verify(&reader, &expected, false)?;
    }
    Ok(json!({
        "preparationMs":preparation, "verificationMs":ms(verification), "metrics":metrics,
        "changedBytes":entries[..changed].iter().map(|e|e.size).sum::<usize>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_simulation_host::{Environment, Link};

    #[test]
    fn worker_config_keeps_the_original_flat_schema() {
        let mut config = json!({
            "workload": "reopen", "concurrency": 4, "readers": 2, "batchSize": 4, "memoryMiB": 128,
            "environment": {
                "rttMs": 1, "statMs": 1, "readMs": 1, "writeMs": 1,
                "diskBytesPerSecond": 1000, "links": [{"afterMs": 0, "upload": 1000, "download": 1000}]
            }
        });
        let parsed: Config = serde_json::from_value(config.clone()).unwrap();
        assert_eq!(parsed.workload, Workload::Reopen);
        assert_eq!(parsed.host.memory_mib, 128);
        config["extra"] = json!(true);
        assert!(serde_json::from_value::<Config>(config).is_err());
    }

    fn input(workload: Workload, n: usize) -> Input {
        Input {
            config: Config {
                workload,
                host: HostConfig {
                    concurrency: 8,
                    readers: 4,
                    batch_size: 32,
                    memory_mib: 128,
                    file_rules: Default::default(),
                    environment: Environment {
                        rtt_ms: 100.,
                        read_ms: 0.1,
                        write_ms: 0.5,
                        stat_ms: 0.05,
                        disk_bytes_per_second: 100_000_000,
                        links: vec![Link {
                            after_ms: 0,
                            upload: 1_000_000,
                            download: 1_000_000,
                        }],
                    },
                },
            },
            entries: (0..n)
                .map(|seed| Entry {
                    path: format!("notes/{seed}.md"),
                    size: 128,
                    seed,
                })
                .collect(),
        }
    }

    #[test]
    fn seeded_notes_match_an_uploaded_vault_on_an_independent_reader() {
        let input = input(Workload::InitialPull, 123);
        let mut key = Zeroizing::new(vec![0u8; 32]);
        MappedCrypto::default().random(&mut key).unwrap();
        let (direct, _) = prepare(&input, &key).unwrap();
        let server = Rc::new(RefCell::new(Remote::default()));
        let writer = Device::new(&input.config.host, server.clone(), &key, 1 << 36).unwrap();
        seed(&writer, &input.entries).unwrap();
        let standard = Device::new(&input.config.host, server, &key, 100).unwrap();
        let expected = input
            .entries
            .iter()
            .map(|entry| (entry.path.clone(), digest(&entry.bytes(false))))
            .collect();
        let pull = |device: &Device| {
            device.clock.run(device.drain(false)).unwrap();
            verify(device, &expected, false).unwrap();
            let counts = device.stats().borrow();
            (
                counts.page_requests,
                counts.download_requests,
                counts.downloaded_bytes,
                counts.store_rows_written,
            )
        };
        assert_eq!(pull(&direct), pull(&standard));
    }

    #[test]
    fn changing_fresh_keys_does_not_change_scheduling_or_work() {
        for work in [
            Workload::InitialPull,
            Workload::InitialPush,
            Workload::Priority,
        ] {
            let a = run(input(work, 103)).unwrap();
            let b = run(input(work, 103)).unwrap();
            for key in [
                "virtualMs",
                "readBytes",
                "writtenBytes",
                "uploadedBytes",
                "downloadedBytes",
                "commitRequests",
                "storeTransactions",
            ] {
                assert_eq!(a["metrics"][key], b["metrics"][key], "{work:?} {key}");
            }
        }
    }

    #[test]
    fn one_slot_and_disabled_batching_still_converge() {
        for work in [Workload::InitialPull, Workload::InitialPush] {
            let mut sample = input(work, 47);
            sample.config.host.concurrency = 1;
            sample.config.host.batch_size = 1;
            sample.config.host.memory_mib = 32;
            sample.config.host.readers = 1;
            let sample = run(sample).unwrap();
            assert_eq!(sample["metrics"]["transferItemsP95"], 1);
            assert_eq!(sample["metrics"]["scheduling"]["peakHttpRequests"], 1);
        }
    }

    #[test]
    fn small_attachments_share_requests_and_probe_past_the_initial_http_limit() {
        let count = 1_500;
        let mut sample = input(Workload::InitialPush, count);
        sample.config.host.concurrency = 32;
        sample.config.host.readers = 8;
        sample.config.host.memory_mib = 512;
        let link = &mut sample.config.host.environment;
        link.rtt_ms = 160.;
        link.read_ms = 0.2;
        link.disk_bytes_per_second = 500 << 20;
        link.links[0].upload = 20 << 20;
        link.links[0].download = 100 << 20;
        for entry in &mut sample.entries {
            entry.path = format!("assets/{}.txt", entry.seed);
            entry.size = 1024;
        }
        let max_time = 15. * link.rtt_ms;
        let result = run(sample).unwrap();
        let metrics = &result["metrics"];
        assert_eq!(metrics["filesApplied"], count);
        assert!(metrics["uploadRequests"].as_u64().unwrap() < 100);
        assert!(metrics["scheduling"]["peakHttpRequests"].as_u64().unwrap() > 12);
        assert!(
            metrics["virtualMs"].as_f64().unwrap() < max_time,
            "{metrics}"
        );
    }

    #[test]
    fn a_page_refill_keeps_unbatched_downloads_parallel_on_a_stable_link() {
        let count = 1_500;
        let mut sample = input(Workload::InitialPull, count);
        sample.config.host.batch_size = 1;
        sample.config.host.concurrency = 32;
        sample.config.host.readers = 8;
        sample.config.host.memory_mib = 512;
        let link = &mut sample.config.host.environment;
        link.rtt_ms = 120.;
        link.read_ms = 0.2;
        link.disk_bytes_per_second = 500 << 20;
        link.links[0].upload = 2 << 20;
        link.links[0].download = 10 << 20;
        // Allow page boundaries and disk work to use a third of the initial
        // twelve slots. A false congestion signal halves that width repeatedly.
        let limit = count as f64 * link.rtt_ms / 8.;
        let result = run(sample).unwrap();
        let metrics = &result["metrics"];
        assert_eq!(metrics["downloadRequests"], count);
        assert_eq!(metrics["filesApplied"], count);
        assert!(metrics["virtualMs"].as_f64().unwrap() < limit, "{metrics}");
    }

    #[test]
    fn invalid_plans_fail_before_setup() {
        assert!(run(input(Workload::Priority, 1)).is_err());
        assert!(run(input(Workload::Move, 999)).is_err());
        assert!(run(input(Workload::Offline, 16)).is_err());
        assert!(run(input(Workload::Reopen, 0)).is_err());
        let mut invalid = input(Workload::InitialPull, 1);
        invalid.config.host.batch_size = 0;
        assert!(run(invalid).is_err());
    }

    #[test]
    fn scan_then_clean_reopen() {
        let initial = run(input(Workload::InitialScan, 12)).unwrap();
        assert_eq!(initial["metrics"]["readCalls"], 12);
        let reopen = run(input(Workload::Reopen, 12)).unwrap();
        assert_eq!(reopen["metrics"]["readCalls"], 0);
    }

    #[test]
    fn only_one_body_crosses_the_wire_for_a_single_edit() {
        for work in [Workload::SinglePush, Workload::SinglePull] {
            let single = run(input(work, 11)).unwrap();
            assert_eq!(single["metrics"]["filesApplied"], 1);
        }
    }

    #[test]
    fn initial_transfers_batch_and_converge() {
        for work in [Workload::InitialPush, Workload::InitialPull] {
            let initial = run(input(work, 117)).unwrap();
            let result = &initial["metrics"];
            assert_eq!(result["filesApplied"], 117);
            assert!(result["transferItemsP95"].as_u64().unwrap() > 1);
            // The journals still cover every file. Independent writes
            // should share transactions, even on a short final page.
            let writes_per_file = if work == Workload::InitialPush { 4 } else { 2 };
            assert!(result["storeTransactions"].as_u64().unwrap() < 117 * writes_per_file);
            assert!(result["storeRowsWritten"].as_u64().unwrap() >= 117 * writes_per_file);
        }
    }

    #[test]
    fn foreground_saves_interrupt_a_backlog() {
        let sample = run(input(Workload::Priority, 141)).unwrap();
        assert_eq!(sample["metrics"]["priorityEdits"], 20);
    }

    #[test]
    fn interrupted_pull_recovers_the_original_snapshot() {
        let sample = run(input(Workload::Resume, 173)).unwrap();
        assert_eq!(sample["metrics"]["filesApplied"], 173);
        assert_eq!(sample["metrics"]["writeCalls"], 173);
        let interrupted = sample["metrics"]["interruptedAt"].as_u64().unwrap();
        assert!((1..173).contains(&interrupted));
        assert!(sample["metrics"]["resumeToFirstFileMs"].as_f64().unwrap() > 0.);
    }

    #[test]
    fn offline_changes_leave_unchanged_files_alone() {
        run(input(Workload::Offline, 115)).unwrap();
    }

    #[test]
    fn moving_a_folder_keeps_the_existing_objects() {
        let sample = run(input(Workload::Move, 1001)).unwrap();
        assert_eq!(sample["metrics"]["uploadedBytes"], 0);
    }

    #[test]
    fn manifest_and_notes_share_a_link() {
        for work in [Workload::InitialPush, Workload::InitialPull] {
            let mut data = input(work, 3);
            data.entries.push(Entry {
                path: "file.bin".into(),
                size: 8 << 20,
                seed: 0,
            });
            run(data).unwrap();
        }
    }
}
