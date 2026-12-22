//! Regression tests and reproducible benchmark for SQLite worker, disk I/O, and crypto offload.
use crate::{
    AsyncCrypto, Error, Executor, OFFLOAD_THRESHOLD, Result, app_data::AppData, vault::Vault,
};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    fs,
    rc::Rc,
    time::{Duration, Instant},
};
use sync_content::{
    blob,
    crypto::Cipher,
    v3::{Block, Id, KeyVersion, MAX_BLOCK},
};
use sync_platform::Crypto;
use sync_runtime::SessionStore;
use sync_vault_io::{
    Writer,
    staging::{Publish, StagedWrite},
};
use sync_vault_store::{Lookup, Op, RemoteBlob, RemoteWrites, Tables};
use zeroize::Zeroizing;

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

struct WorkloadMetrics {
    total_ms: f64,
    first_note_applied_ms: f64,
    max_stall_ms: f64,
    ticks: u64,
}

fn run_mixed_workload(blocks: usize, notes: usize) -> WorkloadMetrics {
    let reactor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = reactor.enter();

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let vault_dir = temp.path().join("vault");
    fs::create_dir(&vault_dir).unwrap();
    let data = AppData::at(&data_dir).unwrap();
    let (_replica, store) = data
        .connect(&vault_dir, "https://bench", "vault-1")
        .unwrap();
    let vault = Vault::new(&vault_dir, &data_dir).unwrap();

    let key = Zeroizing::new(vec![0x42u8; 32]);
    let cipher = Rc::new(Cipher::new(AsyncCrypto::default(), key));
    let vault_id: Id = "00000000-0000-4000-8000-000000000001".parse().unwrap();

    let block_payload = Rc::new(vec![0xABu8; MAX_BLOCK]);
    let note_payload = b"# Benchmark note\n\nSome markdown content for sync testing.\n".to_vec();

    let mut executor = Executor::default();
    let tasks = executor.tasks(Error::closed, Error::congested);

    let done = Rc::new(Cell::new(false));
    let max_stall_ms = Rc::new(Cell::new(0.0f64));
    let ticks = Rc::new(Cell::new(0u64));

    // Periodic 5 ms wake timer on LocalPool.
    let timer_done = done.clone();
    let timer_max = max_stall_ms.clone();
    let timer_ticks = ticks.clone();
    tasks.spawn(async move {
        let interval = Duration::from_millis(5);
        while !timer_done.get() {
            let expected = Instant::now() + interval;
            tokio::time::sleep(interval).await;
            let lag = Instant::now()
                .saturating_duration_since(expected)
                .as_secs_f64()
                * 1000.0;
            if lag > timer_max.get() {
                timer_max.set(lag);
            }
            timer_ticks.set(timer_ticks.get() + 1);
        }
    });

    let start = Instant::now();
    let first_note_applied_ms = Rc::new(Cell::new(None::<f64>));

    executor
        .run(async {
            let mut handles = Vec::new();
            for i in 0..blocks {
                let cipher = cipher.clone();
                let vault = vault.clone();
                let store = store.clone();
                let payload = block_payload.clone();
                let (tx, rx) = tokio::sync::oneshot::channel::<Result<()>>();
                tasks.spawn(async move {
                    let res = async {
                        let block_id: Id =
                            format!("00000000-0000-4000-8000-{i:012}").parse().unwrap();
                        let block = Block {
                            id: block_id,
                            length: payload.len() as u32,
                            sha256: Sha256::digest(&*payload).into(),
                        };
                        let v3 = cipher.v3(vault_id, KeyVersion::MIN);
                        let sealed = v3
                            .seal_block(block, &payload)
                            .await
                            .map_err(|e| Error::Local(format!("{e:?}")))?;
                        let opened = v3
                            .open_block(block, &sealed)
                            .await
                            .map_err(|e| Error::Local(format!("{e:?}")))?;
                        let path = format!("attachments/blob-{i}.bin");
                        vault.mkdir("attachments").await?;
                        vault.binary(&path, &opened).await?;
                        store.checkpoint(i as u64 + 1).await?;
                        Ok(())
                    }
                    .await;
                    let _ = tx.send(res);
                });
                handles.push(rx);
            }

            for i in 0..notes {
                let cipher = cipher.clone();
                let vault = vault.clone();
                let store = store.clone();
                let note = note_payload.clone();
                let first_note = first_note_applied_ms.clone();
                let (tx, rx) = tokio::sync::oneshot::channel::<Result<()>>();
                tasks.spawn(async move {
                    let res = async {
                        let id = format!("note-{i}");
                        let encrypted = cipher
                            .encrypt_blob(&note, &id)
                            .await
                            .map_err(|e| Error::Local(format!("{e:?}")))?;
                        let expected = digest(&note);
                        let opened =
                            blob::decrypt(&cipher, &encrypted, &id, Some(&expected), |m| {
                                Error::Local(m.into())
                            })
                            .await?;
                        let (_, content) = opened
                            .verify(
                                async |b| Ok((digest(&b), b)),
                                || Error::Local("hash".into()),
                            )
                            .await?;
                        let path = format!("notes/note-{i}.md");
                        let ready = vault.stage_verified(&path, &content).await?;
                        ready.publish(Publish::Overwrite).await?;
                        let _ = store.read(&[Lookup::All]).await?;
                        store.checkpoint(100 + i as u64).await?;
                        if first_note.get().is_none() {
                            first_note.set(Some(start.elapsed().as_secs_f64() * 1000.0));
                        }
                        Ok(())
                    }
                    .await;
                    let _ = tx.send(res);
                });
                handles.push(rx);
            }

            for rx in handles {
                rx.await.unwrap()?;
            }
            done.set(true);
            Ok::<_, Error>(())
        })
        .unwrap();

    WorkloadMetrics {
        total_ms: start.elapsed().as_secs_f64() * 1000.0,
        first_note_applied_ms: first_note_applied_ms.get().unwrap_or(f64::NAN),
        max_stall_ms: max_stall_ms.get(),
        ticks: ticks.get(),
    }
}

#[test]
fn local_pool_timer_stays_responsive_during_sqlite_disk_and_crypto_work() {
    let reactor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = reactor.enter();

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let vault_dir = temp.path().join("vault");
    fs::create_dir(&vault_dir).unwrap();
    let data = AppData::at(&data_dir).unwrap();
    let (_replica, store) = data
        .connect(&vault_dir, "https://bench", "vault-1")
        .unwrap();
    let vault = Vault::new(&vault_dir, &data_dir).unwrap();

    let crypto = Rc::new(AsyncCrypto::default());
    let secret = Zeroizing::new(vec![0x42u8; 32]);
    let block_payload = Rc::new(vec![0xABu8; MAX_BLOCK]);
    let note_payload = b"# Note\n\nConcurrent small note write.\n".to_vec();

    let mut executor = Executor::default();
    let tasks = executor.tasks(Error::closed, Error::congested);

    let done = Rc::new(Cell::new(false));
    let max_stall_ms = Rc::new(Cell::new(0.0f64));
    let ticks = Rc::new(Cell::new(0u64));

    // Periodic 5 ms wake timer on LocalPool.
    let timer_done = done.clone();
    let timer_max = max_stall_ms.clone();
    let timer_ticks = ticks.clone();
    tasks.spawn(async move {
        let interval = Duration::from_millis(5);
        while !timer_done.get() {
            let expected = Instant::now() + interval;
            tokio::time::sleep(interval).await;
            let lag = Instant::now()
                .saturating_duration_since(expected)
                .as_secs_f64()
                * 1000.0;
            if lag > timer_max.get() {
                timer_max.set(lag);
            }
            timer_ticks.set(timer_ticks.get() + 1);
        }
    });

    let start = Instant::now();
    executor
        .run(async {
            let key = Rc::new(crypto.derive_aes_key(&secret, "block-key").await?);
            let mut handles = Vec::new();

            // 3 concurrent 8 MiB seal/open + Vault binary write + SQLite checkpoint tasks.
            for i in 0..3u8 {
                let crypto = crypto.clone();
                let key = key.clone();
                let vault = vault.clone();
                let store = store.clone();
                let payload = block_payload.clone();
                let (tx, rx) = tokio::sync::oneshot::channel::<Result<()>>();
                tasks.spawn(async move {
                    let res = async {
                        let nonce = [i + 1; 12];
                        let sealed = crypto.seal(&key, &nonce, b"aad", b"hdr", &payload).await?;
                        let opened = crypto.open(&key, &nonce, b"aad", &sealed, 3).await?;
                        assert_eq!(opened.len(), payload.len());
                        vault.mkdir("attachments").await?;
                        vault
                            .binary(&format!("attachments/b-{i}.bin"), &opened)
                            .await?;
                        store.checkpoint(u64::from(i) + 1).await?;
                        Ok(())
                    }
                    .await;
                    let _ = tx.send(res);
                });
                handles.push(rx);
            }

            // 10 concurrent small note staged writes + SQLite reads/checkpoints.
            let cipher = Rc::new(Cipher::new(AsyncCrypto::default(), secret.clone()));
            for i in 0..10u64 {
                let cipher = cipher.clone();
                let vault = vault.clone();
                let store = store.clone();
                let note = note_payload.clone();
                let (tx, rx) = tokio::sync::oneshot::channel::<Result<()>>();
                tasks.spawn(async move {
                    let res = async {
                        let id = format!("note-{i}");
                        let encrypted = cipher
                            .encrypt_blob(&note, &id)
                            .await
                            .map_err(|e| Error::Local(format!("{e:?}")))?;
                        let expected = digest(&note);
                        let opened =
                            blob::decrypt(&cipher, &encrypted, &id, Some(&expected), |m| {
                                Error::Local(m.into())
                            })
                            .await?;
                        let (_, content) = opened
                            .verify(
                                async |b| Ok((digest(&b), b)),
                                || Error::Local("hash".into()),
                            )
                            .await?;
                        let path = format!("notes/{i}.md");
                        let ready = vault.stage_verified(&path, &content).await?;
                        ready.publish(Publish::Overwrite).await?;
                        let _ = store.read(&[Lookup::All]).await?;
                        store.checkpoint(100 + i).await?;
                        Ok(())
                    }
                    .await;
                    let _ = tx.send(res);
                });
                handles.push(rx);
            }

            for rx in handles {
                rx.await.unwrap()?;
            }
            done.set(true);
            Ok::<_, Error>(())
        })
        .unwrap();

    let total_ms = start.elapsed().as_secs_f64() * 1000.0;
    let max_stall = max_stall_ms.get();
    let tick_count = ticks.get();
    println!("STALL_TEST total_ms={total_ms:.2} max_stall_ms={max_stall:.2} ticks={tick_count}");
    assert!(
        tick_count >= 10,
        "expected periodic 5 ms timer to keep firing on LocalPool during offload; got {tick_count} ticks in {total_ms:.2} ms (max_stall_ms={max_stall:.2})"
    );
    assert!(
        max_stall < total_ms * 0.25 && max_stall < 150.0,
        "LocalPool stalled for {max_stall:.2} ms out of {total_ms:.2} ms total ({tick_count} ticks)"
    );
}

#[test]
fn dropping_unpublished_ready_cleans_verified_temp_without_blocking_and_guards_replaced_names() {
    let reactor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = reactor.enter();

    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let cipher = Cipher::new(AsyncCrypto::default(), Zeroizing::new(vec![7; 32]));
    let body = b"staged payload".to_vec();

    let mut executor = Executor::default();
    executor.run(async {
        let encrypted = cipher.encrypt_blob(&body, "blob-1").await.unwrap();
        let expected = digest(&body);
        let opened = blob::decrypt(&cipher, &encrypted, "blob-1", Some(&expected), |m| {
            Error::Local(m.into())
        })
        .await
        .unwrap();
        let (_, content) = opened
            .verify(
                async |b| Ok((digest(&b), b)),
                || Error::Local("hash".into()),
            )
            .await
            .unwrap();

        // Case 1: drop an unpublished staged write; verified temp file should be cleaned up.
        let ready = vault.stage_verified("note.md", &content).await.unwrap();
        drop(ready);

        // Wait briefly for the spawned blocking cleanup task to unlink the temp file.
        let deadline = Instant::now() + Duration::from_secs(2);
        while fs::read_dir(dir.path()).unwrap().count() > 0 {
            assert!(Instant::now() < deadline, "temp file was not cleaned up");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Case 2: replace the temp name with an unrelated file; drop must NOT unlink it.
        let ready = vault.stage_verified("note.md", &content).await.unwrap();
        let tmp_path = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".synch-write-")
            })
            .expect("expected staged temp file");
        fs::rename(&tmp_path, dir.path().join("moved")).unwrap();
        fs::write(&tmp_path, b"user-file").unwrap();
        drop(ready);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(fs::read(&tmp_path).unwrap(), b"user-file");
    });
}

#[test]
fn async_crypto_round_trips_below_and_above_offload_threshold() {
    async fn check(crypto: AsyncCrypto<Error>) {
        let secret = Zeroizing::new(vec![9u8; 32]);
        let nonce = [3u8; 12];
        let aad = b"aad";
        let header = b"hdr";
        let key = crypto.derive_aes_key(&secret, "test-info").await.unwrap();
        for size in [
            0,
            128,
            OFFLOAD_THRESHOLD - 1,
            OFFLOAD_THRESHOLD,
            OFFLOAD_THRESHOLD + 4096,
        ] {
            let plain = vec![0x5Au8; size];
            let sealed = crypto
                .seal(&key, &nonce, aad, header, &plain)
                .await
                .unwrap();
            assert!(sealed.starts_with(header));
            let opened = crypto
                .open(&key, &nonce, aad, &sealed, header.len())
                .await
                .unwrap();
            assert_eq!(opened, plain);
        }
    }

    // Outside Tokio runtime (fallback inline path).
    futures_executor::block_on(check(AsyncCrypto::default()));

    // Inside Tokio runtime (offload path for >= OFFLOAD_THRESHOLD).
    let reactor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = reactor.enter();
    let mut executor = Executor::default();
    executor.run(check(AsyncCrypto::default()));
}

#[test]
fn store_inspect_and_lock_lifetime_work_outside_tokio_runtime() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    let vault_dir = temp.path().join("vault");
    fs::create_dir(&vault_dir).unwrap();
    let data = AppData::at(&data_dir).unwrap();
    let (replica, store) = data
        .connect(&vault_dir, "https://server", "vault-1")
        .unwrap();

    futures_executor::block_on(async {
        store.checkpoint(42).await.unwrap();
        store
            .cache("blob-1", "hash-1", b"ciphertext", "entry-1", 123.0)
            .await
            .unwrap();
        assert_eq!(
            store.cached("blob-1").await.unwrap(),
            Some((Some("hash-1".into()), b"ciphertext".to_vec()))
        );
        // Exercise RemoteWrites::commit_remote converting Rc<RemoteBlobs> to owned Send data.
        let blobs = Rc::from([Some(RemoteBlob {
            blob_id: "blob-2".into(),
            hash: "hash-2".into(),
            entry_id: "entry-2".into(),
            bytes: b"remote-bytes".to_vec(),
            cached_at: 456.0,
        })]);
        let _ = store
            .commit_remote(Op::Reconcile(vec![]), blobs)
            .await
            .unwrap();
    });

    // Clone holds the worker and writer.lock alive until the last handle drops.
    let clone = store.clone();
    drop(store);
    assert!(replica.open("https://server", "vault-1").is_err());

    // Read-only inspect works outside Tokio while the writer holds the lock.
    let inspected = replica.inspect().unwrap();
    assert_eq!(inspected.identity().unwrap().2, 42);
    assert!(!inspected.progress().unwrap().1);
    drop(inspected);

    // Dropping the last Store handle closes SQLite and releases writer.lock synchronously.
    drop(clone);
    let reopened = replica.open("https://server", "vault-1").unwrap();
    assert_eq!(reopened.identity().unwrap().2, 42);
}

#[test]
#[ignore = "benchmark harness; run with --release -- --ignored --nocapture"]
fn mixed_workload_benchmark() {
    let metrics = run_mixed_workload(4, 24);
    println!(
        "POSTFIX_RESULT total_ms={:.2} first_note_applied_ms={:.2} max_stall_ms={:.2} ticks={}",
        metrics.total_ms, metrics.first_note_applied_ms, metrics.max_stall_ms, metrics.ticks
    );
}
