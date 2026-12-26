use super::*;
use sync_simulation_host::{Environment, Fault, Link};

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
    assert_eq!(parsed.remote, RemoteKind::Memory);
    config["remote"] = json!("unknown");
    assert!(serde_json::from_value::<Config>(config.clone()).is_err());
    config["remote"] = json!("api");
    assert_eq!(
        serde_json::from_value::<Config>(config.clone())
            .unwrap()
            .remote,
        RemoteKind::Api
    );
    config["extra"] = json!(true);
    assert!(serde_json::from_value::<Config>(config).is_err());
}

fn input(workload: Workload, n: usize) -> Input {
    Input {
        config: Config {
            workload,
            remote: RemoteKind::Memory,
            fault: None,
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
                        ..Default::default()
                    }],
                    ..Default::default()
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
fn attachment_save_starts_during_a_distinct_block_upload() {
    let mut test = input(Workload::AttachmentSave, 0);
    test.config.host.memory_mib = 512;
    test.entries = Workload::AttachmentSave.entries("blocks-note").unwrap();
    let size = test.entries[0].size;
    let sample = run(test).unwrap();
    let metrics = &sample["metrics"];
    assert_eq!(metrics["filesApplied"], 2);
    assert_eq!(metrics["priorityEdits"], 1);
    assert!(metrics["uploadRequests"].as_u64().unwrap() >= 6);
    assert!(metrics["uploadedBytes"].as_u64().unwrap() > size as u64);
    assert!(metrics["vaultCopyBytes"].as_u64().unwrap() >= size as u64);
}

#[test]
fn attachment_save_includes_the_next_turn_under_exclusive_memory_pressure() {
    let mut test = input(Workload::AttachmentSave, 0);
    test.config.host.memory_mib = 32;
    test.entries = Workload::AttachmentSave.entries("blocks-note").unwrap();
    let sample = run(test).unwrap();
    let metrics = &sample["metrics"];
    assert_eq!(metrics["priorityEdits"], 1);
    assert_eq!(metrics["filesApplied"], 2);
    assert_eq!(metrics["notesBeforeFirstAttachment"], 0);
    assert!(metrics["priorityEditP95Ms"].as_f64().unwrap() > 0.);
}

#[test]
fn interrupted_second_block_resolves_the_manifest_cursor_on_both_remotes() {
    for remote in [RemoteKind::Memory, RemoteKind::Api] {
        let mut test = input(Workload::InitialPush, 0);
        test.config.remote = remote;
        test.config.fault = Some(Injection {
            kind: Fault::UploadInterrupted,
            at: 2,
        });
        test.entries = Workload::InitialPush.entries("blocks").unwrap();
        let sample = run(test).unwrap();
        let metrics = &sample["metrics"];
        assert_eq!(metrics["faultFired"], 1);
        assert_eq!(metrics["acceptedRevisions"], 1);
        assert_eq!(metrics["filesApplied"], 1);
        assert!(metrics["duplicateUploadBytes"].as_u64().unwrap() > 0);
    }
}

#[test]
fn seeded_notes_match_an_uploaded_vault_on_an_independent_reader() {
    let input = input(Workload::InitialPull, 123);
    let seeded = Simulation::new(input.config.host.clone(), RemoteKind::Memory).unwrap();
    let (direct, _) = prepare(&input, &seeded).unwrap();
    let uploaded = Simulation::new(input.config.host.clone(), RemoteKind::Memory).unwrap();
    let writer = uploaded.join().unwrap();
    seed(&writer, &input.entries).unwrap();
    let standard = uploaded.join().unwrap();
    let expected = input
        .entries
        .iter()
        .map(|entry| (entry.path.clone(), digest(&entry.bytes(false))))
        .collect();
    let pull = |device: &Device| {
        device.clock.run(device.transfer(Request::Pull)).unwrap();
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
fn both_remotes_converge_with_the_same_measured_changes() {
    for work in [
        Workload::InitialScan,
        Workload::SharedPull,
        Workload::Reopen,
        Workload::InitialPush,
        Workload::InitialPull,
        Workload::SinglePush,
        Workload::SinglePull,
        Workload::Offline,
        Workload::Move,
        Workload::Priority,
        Workload::Resume,
    ] {
        let count = if work == Workload::Move { 1001 } else { 117 };
        let memory = run(input(work, count)).unwrap();
        let mut sample = input(work, count);
        sample.config.remote = RemoteKind::Api;
        let api = run(sample).unwrap_or_else(|e| panic!("{work:?}: {e}"));
        for field in ["filesApplied", "readBytes", "writtenBytes", "priorityEdits"] {
            assert_eq!(
                api["metrics"][field], memory["metrics"][field],
                "{work:?} {field}"
            );
        }
        assert_eq!(api["changedBytes"], memory["changedBytes"]);
    }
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
fn recording_preserves_the_schedule_and_counts_cancelled_io() {
    use sync_simulation_host::trace::{Kind, Phase};
    for work in [Workload::Resume, Workload::InitialPush] {
        let (plain, empty) = run_instrumented(input(work, 173), false).unwrap();
        assert!(empty.is_none());
        let (sample, trace) = run_instrumented(input(work, 173), true).unwrap();
        let trace = trace.unwrap();
        let metrics = &sample["metrics"];
        for field in [
            "virtualMs",
            "httpRequests",
            "uploadRequests",
            "downloadRequests",
            "writeCalls",
            "readCalls",
            "commitRequests",
            "filesApplied",
            "downloadedBytes",
            "uploadedBytes",
            "interruptedAt",
        ] {
            assert_eq!(metrics[field], plain["metrics"][field], "{field}");
        }
        assert!(
            trace
                .memory
                .iter()
                .any(|s| s.phase == Phase::Measurement && s.reserved > 0.)
        );
        let measured = || {
            trace
                .operations
                .iter()
                .filter(|o| o.phase == Phase::Measurement)
        };
        assert!(measured().any(|o| o.kind == Kind::CpuPoll && o.finished > o.queued));
        assert!(measured().any(|o| o.predecessor.is_some()));
        assert_eq!(
            measured()
                .filter(|o| matches!(o.kind, Kind::Upload | Kind::Download | Kind::Control))
                .count(),
            metrics["httpRequests"].as_u64().unwrap() as usize
        );
        for (kind, key) in [
            (Kind::Commit, "commitRequests"),
            (Kind::Read, "readCalls"),
            (Kind::Write, "writeCalls"),
        ] {
            assert_eq!(
                measured().filter(|o| o.kind == kind && o.completed).count(),
                metrics[key].as_u64().unwrap() as usize
            );
        }
        for (kind, key) in [
            (Kind::Upload, "uploadedBytes"),
            (Kind::Download, "downloadedBytes"),
        ] {
            assert_eq!(
                measured()
                    .filter(|o| o.kind == kind && o.completed)
                    .map(|o| o.bytes)
                    .sum::<usize>(),
                metrics[key].as_u64().unwrap() as usize
            );
        }
        if work == Workload::Resume {
            assert!(measured().any(
                |o| !o.completed && matches!(o.kind, Kind::Download | Kind::Write | Kind::Stat)
            ));
        } else {
            assert!(
                trace
                    .operations
                    .iter()
                    .any(|o| o.phase == Phase::Setup && o.kind == Kind::CpuHash)
            );
            assert!(
                trace
                    .operations
                    .iter()
                    .any(|o| o.phase == Phase::Verification && o.kind == Kind::Download)
            );
        }
    }
}

#[test]
fn every_requested_fault_fires_and_recovers_without_an_extra_sync() {
    for (kind, work) in [
        (Fault::NetworkError, Workload::InitialPull),
        (Fault::Timeout, Workload::SinglePull),
        (Fault::DiskFull, Workload::InitialPull),
        (Fault::WriteError, Workload::SinglePull),
        (Fault::UploadInterrupted, Workload::InitialPush),
        (Fault::UploadInterrupted, Workload::SinglePush),
        (Fault::AfterCommit, Workload::SinglePush),
        (Fault::Throttle, Workload::InitialPush),
    ] {
        let mut test = input(work, 17);
        if kind == Fault::AfterCommit {
            test.config.remote = RemoteKind::Api;
        }
        test.config.fault = Some(Injection { kind, at: 1 });
        let sample = run(test).unwrap_or_else(|e| panic!("{work:?} {kind:?}: {e}"));
        let m = &sample["metrics"];
        assert_eq!(m["faultFired"], 1);
        assert_eq!(m["retryCount"], 1);
        assert_eq!(
            m["acceptedRevisions"],
            if work.uploads() { work.changes(17) } else { 0 }
        );
        assert!(
            m["firstRecoveredFileMs"].as_f64().unwrap() <= m["convergenceMs"].as_f64().unwrap()
        );
        if kind == Fault::AfterCommit {
            assert_eq!(m["commitAttempts"], 2);
            assert_eq!(m["acceptedRevisions"], 1);
            assert_eq!(m["duplicateBytes"], 0);
        }
        if kind == Fault::UploadInterrupted && work == Workload::SinglePush {
            let clean = m["referenceUploadBytes"].as_u64().unwrap();
            assert_eq!(m["wireUploadBytes"], clean + clean.div_ceil(2));
            assert_eq!(m["duplicateBytes"], clean.div_ceil(2));
        }
        if kind == Fault::WriteError {
            assert_eq!(m["duplicateBytes"], m["referenceDownloadBytes"]);
        }
        assert!(m["faultAtMs"].as_f64().unwrap() <= m["virtualMs"].as_f64().unwrap());
        if kind == Fault::Timeout {
            assert!(m["virtualMs"].as_f64().unwrap() >= 30_000.);
        }
        if kind == Fault::Throttle {
            assert!(m["virtualMs"].as_f64().unwrap() >= 5_000.);
        }
    }
}

#[test]
fn rejects_unsupported_faults_and_missed_triggers() {
    let mut test = input(Workload::SinglePush, 10);
    test.config.fault = Some(Injection {
        kind: Fault::AfterCommit,
        at: 1,
    });
    assert!(run(test).unwrap_err().to_string().contains("Unsupported"));
    let mut test = input(Workload::InitialPull, 10);
    test.config.fault = Some(Injection {
        kind: Fault::DiskFull,
        at: 11,
    });
    assert!(run(test).unwrap_err().to_string().contains("missed fault"));
}

#[test]
fn model_memory_is_independent_of_engine_admission() {
    use sync_simulation_host::MemoryModel;
    let mut test = input(Workload::InitialPull, 11);
    test.config.host.environment.memory = Some(MemoryModel {
        capacity_bytes: 1 << 20,
        pressure_bytes: 5000,
        fail_at: None,
    });
    let sample = run(test).unwrap();
    let metrics = &sample["metrics"];
    assert_eq!(metrics["budgetBytes"], 128 << 20);
    assert!(metrics["peakModelBytes"].as_u64().unwrap() > 5000);
    assert_eq!(
        metrics["modelReleasedBytes"],
        metrics["modelAllocatedBytes"]
    );
    assert_eq!(metrics["modelAllocationFailures"], 0);
    for work in [
        Workload::InitialPull,
        Workload::InitialScan,
        Workload::InitialPush,
    ] {
        let mut test = input(work, 11);
        test.config.host.environment.memory = Some(MemoryModel {
            capacity_bytes: 1 << 20,
            pressure_bytes: 0,
            fail_at: Some(1),
        });
        assert_eq!(
            run(test).unwrap_err(),
            sync_simulation_host::Error::Allocation
        );
    }
}

#[test]
fn edits_during_the_initial_pull_converge_on_both_remotes() {
    for kind in [RemoteKind::Memory, RemoteKind::Api] {
        for n in [10, 173] {
            let mut setup = input(Workload::InitialEdit, n);
            setup.config.remote = kind;
            let sample = run(setup).unwrap();
            let metrics = &sample["metrics"];
            assert!((1..n as u64).contains(&metrics["foregroundAt"].as_u64().unwrap()));
            assert_eq!(metrics["filesApplied"], n);
            assert_eq!(metrics["commitRequests"], 1);
            assert_eq!(metrics["uploadRequests"], 1);
        }
    }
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

#[test]
fn matching_contents_cannot_mask_extra_revisions_or_a_lost_edit() -> Result<()> {
    let mut test = input(Workload::SinglePush, 3);
    test.config.remote = RemoteKind::Api;
    let simulation = Simulation::new(test.config.host.clone(), test.config.remote)?;
    let (device, _) = prepare(&test, &simulation)?;
    let expected = test.config.workload.expected(&test.entries, None)?;
    let checkpoint = Checkpoint::new(&test, &simulation, &device)?;
    let target = &test.entries[0];
    // Publish the same final content through three distinct revisions.
    for edited in [true, false, true] {
        device.vault.put(&target.path, target.bytes(edited));
        device.clock.run(async {
            device.observe(&target.path, Change::Modify).await?;
            device.transfer(Request::Push).await
        })?;
    }
    verify(&device, &expected, false)?;
    let err = checkpoint
        .verify(&simulation, &device, 0., &mut json!({}))
        .unwrap_err();
    assert_eq!(err.to_string(), "Expected 1 accepted revisions, got 3");

    // Even a consistent server and index cannot hide a lost local edit.
    device.vault.put(&target.path, target.bytes(false));
    assert_eq!(
        verify(&device, &expected, false).unwrap_err().to_string(),
        "Vault path or content mismatch"
    );
    Ok(())
}
