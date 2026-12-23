//! Check V2 blob references, checkpoints and local-only conflict files.
//! Generated device sequences and V3 convergence live in the simulator.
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
    expect_stable(devices, expected).await;
}

// Already-pulled replicas must have the right bindings before the first
// rescan, and the rescan must leave every path and server revision intact.
async fn expect_stable(devices: &[&Device], expected: &Files) {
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
fn v2_write_failure_keeps_conflicts_local_until_explicit_rename() {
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
        // V2 publishes these local copies only after an explicit rename.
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

// A V2 page can end while the previous owner still occupies a name.
// Check the row bindings immediately after pull, without a repair scan.
#[test]
fn v2_listing_rebinds_a_reused_path_across_page_boundaries() {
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
        let replacement = a.entry_id(PATH).await;
        assert_ne!(replacement, original);
        a.publish("archive.bin", "edited after rename").await;
        for (reader, limit) in [(&b, Some(1)), (&c, None)] {
            a.remote.page_limit.set(limit);
            reader.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(reader.cursor(), a.cursor());
            assert_eq!(reader.entry_id("archive.bin").await, original);
            assert_eq!(reader.entry_id(PATH).await, replacement);
            assert!(reader.copies().is_empty());
        }
        expect_stable(
            &[&a, &b, &c],
            &Files::from([
                (PATH.into(), "replacement".into()),
                ("archive.bin".into(), "edited after rename".into()),
            ]),
        )
        .await;
    });
}

#[test]
fn v2_single_entry_pages_preserve_both_blob_bindings_across_a_swap() {
    crate::test_support::run_ready(async {
        let [a, b, c] = three();
        a.publish("a.md", "left").await;
        a.publish("b.md", "right").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let left = a.entry_id("a.md").await;
        let right = a.entry_id("b.md").await;
        for (from, to) in [("a.md", "temp.md"), ("b.md", "a.md"), ("temp.md", "b.md")] {
            a.rename(from, to).await;
            a.push().await.unwrap();
        }
        for reader in [&a, &b, &c] {
            reader.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(reader.entry_id("a.md").await, right);
            assert_eq!(reader.entry_id("b.md").await, left);
            assert!(reader.copies().is_empty());
        }
        expect_stable(
            &[&a, &b, &c],
            &Files::from([
                ("a.md".into(), "right".into()),
                ("b.md".into(), "left".into()),
            ]),
        )
        .await;
    });
}
