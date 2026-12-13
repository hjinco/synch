//! Compare independent replicas with the user's intended files, including
//! after a further scan and sync that must leave the server unchanged.
use super::*;
use std::collections::BTreeMap;

pub(super) fn three() -> [Device; 3] {
    let (a, b) = pair();
    let c = Device::new("c", &a.remote);
    a.remote.page_limit.set(Some(1));
    a.remote.reverse_replies.set(true);
    [a, b, c]
}

type Files = BTreeMap<String, String>;

pub(super) async fn converge<'a>(devices: impl AsRef<[&'a Device]>, expected: &Files) {
    let devices = devices.as_ref();
    // One pass publishes offline edits. The second lets earlier devices see
    // later commits. Never retry until an assertion happens to pass.
    for _ in 0..2 {
        for &d in devices {
            d.sync().await.unwrap();
        }
    }
    let remote = &devices[0].remote;
    let commits = remote.commit_order.borrow().len();
    let cursor = remote.cursor.get();
    let uploads = remote.uploads.get();
    let entries: Vec<_> = remote.entries.borrow().values().cloned().collect();
    assert_eq!(
        entries.iter().filter(|s| !s.deleted).count(),
        expected.len()
    );
    let before: Vec<_> = devices
        .iter()
        .map(|d| d.disk().writer.files.borrow().clone())
        .collect();
    for repeat in [false, true] {
        for (&d, original) in devices.iter().zip(&before) {
            if repeat {
                d.scan().await.unwrap();
                d.sync().await.unwrap();
                assert_eq!(
                    &*d.disk().writer.files.borrow(),
                    original,
                    "rescan changed vault bytes"
                );
            }
            let files: Files = d
                .disk()
                .writer
                .files
                .borrow()
                .iter()
                .filter(|(p, _)| crate::rules::conflict_original(p).is_none())
                .map(|(p, b)| (p.clone(), String::from_utf8(b.clone()).unwrap()))
                .collect();
            let name = d.disk().identity.as_ref().unwrap().name;
            assert_eq!(&files, expected, "device={name} repeat={repeat}");
            assert_eq!(d.cursor(), cursor);
            assert!(d.vault.mutations().await.unwrap().is_empty());
            assert!(d.disk().journals.borrow().is_empty());
            for s in &entries {
                let state = d.disk().state(&s.entry_id);
                let row = &state["remote"];
                assert_eq!(row["revision"], s.revision, "{}", s.entry_id);
                assert_eq!(row["deleted"], s.deleted);
                if !s.deleted {
                    let path = row["path"].as_str().unwrap();
                    assert_eq!(d.entry_id(path).await, s.entry_id);
                    assert_eq!(row["hash"], disk::hash(expected[path].as_bytes()));
                    assert_eq!(row["blobId"].as_str(), s.blob_id.as_deref());
                    assert_eq!(state["local"]["hash"], row["hash"]);
                    assert_eq!(state["local"]["path"], path);
                }
            }
        }
    }
    assert_eq!(remote.cursor.get(), cursor);
    assert_eq!(remote.uploads.get(), uploads);
    assert_eq!(remote.commit_order.borrow().len(), commits);
}

#[test]
fn lost_ack_and_interrupted_download_preserve_three_offline_versions() {
    crate::test_support::run_ready(async {
        let [mut a, mut b, c] = three();
        a.publish(PATH, "base").await;
        for d in [&b, &c] {
            d.pull(PullMode::Scheduled).await.unwrap();
        }
        a.edit(PATH, "first").await;
        a.live.lose_reply.set(true);
        assert_eq!(a.push().await.err().unwrap(), live::REPLY_LOST);
        a.restart();
        b.disk().fail.write.set(Some(PATH));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.disk().journals.borrow().len(), 1);
        b.disk().put(PATH, "second");
        b.restart();
        b.recover().await.unwrap();
        c.edit(PATH, "third").await;
        c.live.fail_upload.set(Some("disconnected"));
        assert_eq!(c.push().await.err().unwrap(), "disconnected");
        converge([&c, &b, &a], &Files::from([(PATH.into(), "first".into())])).await;
        assert_eq!(a.remote.cursor.get(), 2);
        assert!(a.copies().is_empty());
        assert_eq!(b.copies(), ["second"]);
        assert_eq!(c.copies(), ["third"]);
        for (d, path) in [(&b, "second.bin"), (&c, "third.bin")] {
            let copy = d.disk().trace.conflicts.borrow()[0]
                .conflict_path
                .clone()
                .unwrap();
            d.rename(&copy, path).await;
        }
        converge(
            [&a, &b, &c],
            &Files::from([
                (PATH.into(), "first".into()),
                ("second.bin".into(), "second".into()),
                ("third.bin".into(), "third".into()),
            ]),
        )
        .await;
    });
}

#[test]
fn offline_rename_and_path_reuse_reach_a_device_that_missed_the_move() {
    crate::test_support::run_ready(async {
        let [a, b, c] = three();
        a.publish(PATH, "original").await;
        let id = a.entry_id(PATH).await;
        for d in [&b, &c] {
            d.pull(PullMode::Scheduled).await.unwrap();
        }
        a.rename(PATH, "archive.bin").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        b.publish(PATH, "replacement").await;
        c.edit("offline.md", "offline").await;
        converge(
            [&c, &a, &b],
            &Files::from([
                (PATH.into(), "replacement".into()),
                ("archive.bin".into(), "original".into()),
                ("offline.md".into(), "offline".into()),
            ]),
        )
        .await;
        for d in [&a, &b, &c] {
            assert_eq!(d.entry_id("archive.bin").await, id);
            assert_ne!(d.entry_id(PATH).await, id);
            assert!(d.copies().is_empty());
        }
    });
}

// Fixed xorshift32 sequence so a failing schedule replays across platforms.
pub(super) fn pick(seed: &mut u32, count: usize) -> usize {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 17;
    *seed ^= *seed << 5;
    *seed as usize % count
}

#[test]
fn seeded_offline_edits_survive_rotating_writers_and_reconnects() {
    for seed in [1, 17, 42, 2026] {
        crate::test_support::run_ready(async {
            let devices = three();
            let mut expected = Files::new();
            let mut rng = seed;
            // Each folder has one offline writer per round. Rotating ownership
            // lets us predict exact bytes independently of conflict resolution.
            for round in 0..4 {
                for step in 0..12 {
                    let folder = pick(&mut rng, 3);
                    let writer = (folder + round) % 3;
                    let d = &devices[writer];
                    let slot = pick(&mut rng, 2);
                    let path = format!("{folder}/{slot}.md");
                    let other = format!("{folder}/{}.md", 1 - slot);
                    let op = pick(&mut rng, 4);
                    let trace = format!("seed={seed} round={round} step={step} writer={writer}");
                    match op {
                        0 if expected.contains_key(&path) => {
                            eprintln!("{trace} delete {path}");
                            d.remove(&path).await;
                            expected.remove(&path);
                        }
                        1 if expected.contains_key(&path) && !expected.contains_key(&other) => {
                            eprintln!("{trace} rename {path} to {other}");
                            d.rename(&path, &other).await;
                            let body = expected.remove(&path).unwrap();
                            expected.insert(other, body);
                        }
                        _ => {
                            let body = format!("내용 {round}/{step}");
                            eprintln!("{trace} write {path}");
                            d.edit(&path, &body).await;
                            expected.insert(path, body);
                        }
                    }
                    if pick(&mut rng, 4) == 0 {
                        eprintln!("{trace} sync");
                        d.sync().await.unwrap();
                    }
                }
                let first = pick(&mut rng, 3);
                eprintln!("sync all starting with {first}");
                converge(
                    std::array::from_fn::<_, 3, _>(|i| &devices[(first + i) % 3]),
                    &expected,
                )
                .await;
                for d in &devices {
                    assert!(d.copies().is_empty());
                }
            }
        });
    }
}

#[test]
fn independent_markdown_edits_merge_in_every_reconnect_order() {
    const NOTE: &str = "shared.md";
    for first in 0..3 {
        for next in [1, 2] {
            crate::test_support::run_ready(async {
                let devices = three();
                devices[0].publish(NOTE, "one\n-\ntwo\n-\nthree\n").await;
                for d in &devices[1..] {
                    d.pull(PullMode::Scheduled).await.unwrap();
                }
                devices[0].edit(NOTE, "첫째\n-\ntwo\n-\nthree\n").await;
                devices[1].edit(NOTE, "one\n-\n둘째\n-\nthree\n").await;
                devices[2].edit(NOTE, "one\n-\ntwo\n-\n셋째\n").await;
                let order = std::array::from_fn::<_, 3, _>(|i| &devices[(first + i * next) % 3]);
                converge(
                    order,
                    &Files::from([(NOTE.into(), "첫째\n-\n둘째\n-\n셋째\n".into())]),
                )
                .await;
                for d in &devices {
                    assert!(d.copies().is_empty());
                }
            });
        }
    }
}

#[test]
fn a_replacement_can_arrive_before_the_revision_that_releases_its_path() {
    crate::test_support::run_ready(async {
        let [a, b, c] = three();
        a.publish(PATH, "original").await;
        let original = a.entry_id(PATH).await;
        for d in [&b, &c] {
            d.pull(PullMode::Scheduled).await.unwrap();
        }
        a.rename(PATH, "archive.bin").await;
        a.push().await.unwrap();
        a.publish(PATH, "replacement").await;
        // The latest-state listing no longer contains the intermediate rename.
        a.publish("archive.bin", "edited after rename").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        a.remote.page_limit.set(None);
        c.pull(PullMode::Scheduled).await.unwrap();
        converge(
            [&a, &b, &c],
            &Files::from([
                (PATH.into(), "replacement".into()),
                ("archive.bin".into(), "edited after rename".into()),
            ]),
        )
        .await;
        for d in [&b, &c] {
            assert_eq!(d.entry_id("archive.bin").await, original);
            assert_ne!(d.entry_id(PATH).await, original);
            assert!(d.copies().is_empty());
        }
    });
}

#[test]
fn a_swap_preserves_both_identities_even_when_the_temporary_name_is_never_seen() {
    crate::test_support::run_ready(async {
        let [a, b, c] = three();
        a.publish("a.md", "left").await;
        a.publish("b.md", "right").await;
        let left = a.entry_id("a.md").await;
        let right = a.entry_id("b.md").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        for (from, to) in [("a.md", "temp.md"), ("b.md", "a.md"), ("temp.md", "b.md")] {
            a.rename(from, to).await;
            a.push().await.unwrap();
        }
        converge(
            [&a, &b, &c],
            &Files::from([
                ("a.md".into(), "right".into()),
                ("b.md".into(), "left".into()),
            ]),
        )
        .await;
        for d in [&a, &b, &c] {
            assert_eq!(d.entry_id("a.md").await, right);
            assert_eq!(d.entry_id("b.md").await, left);
            assert!(d.copies().is_empty());
        }
    });
}
