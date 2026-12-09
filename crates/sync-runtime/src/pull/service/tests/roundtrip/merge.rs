use super::*;

const NOTE: &str = "Folder/note.md";
const BASE: &str = "Title\n\noriginal line\n";
const LOCAL: &str = "Title\n\nlocal line\n";
const REMOTE: &str = "Remote title\n\noriginal line\n";
const MERGED: &str = "Remote title\n\nlocal line\n";

async fn divergent(base: &str, local: &str, remote: &str) -> (Device, Device, String) {
    let (a, b) = pair();
    a.edit(NOTE, base).await;
    a.push().await.unwrap();
    b.pull(PullMode::Scheduled).await.unwrap();
    b.edit(NOTE, local).await;
    a.edit(NOTE, remote).await;
    a.push().await.unwrap();
    let id = b.vault.owner(NOTE).await.unwrap().unwrap().entry_id;
    (a, b, id)
}

#[test]
fn clean_merge_rebases_and_publishes_exact_utf8_bytes() {
    async {
        let base = "\u{feff}one\u{2028}two\u{2029}three\n";
        let local = "\u{feff}intro\none\u{2028}two\u{2029}three\n";
        let remote = "\u{feff}ONE\u{2028}two\u{2029}three\n";
        let merged = "\u{feff}intro\nONE\u{2028}two\u{2029}three\n";
        let (a, b, id) = divergent(base, local, remote).await;
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(merged));
        assert!(b.disk().conflicts.borrow().is_empty());
        let state = b.disk().state(&id);
        let dirty = &state["dirty"];
        assert_eq!(state["remote"]["revision"], 2);
        assert_eq!(state["remote"]["hash"], disk::hash(remote.as_bytes()));
        assert_eq!(dirty["baseRevision"], 2);
        assert_eq!(dirty["baseBlobId"], state["remote"]["blobId"]);
        assert_eq!(dirty["baseHash"], state["remote"]["hash"]);
        assert_eq!(dirty["hash"], disk::hash(merged.as_bytes()));
        assert_eq!(state["local"]["hash"], dirty["hash"]);
        assert_eq!(state["local"]["blobId"], dirty["blobId"]);
        let base_id = dirty["baseBlobId"].as_str().unwrap();
        assert_eq!(
            b.disk().cached.borrow()[base_id].0,
            disk::hash(remote.as_bytes())
        );
        let uploads = a.remote.uploads.get();
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.remote.uploads.get(), uploads + 1);
        assert!(b.vault.mutations().await.unwrap().is_empty());
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 3);
        assert_eq!(b.disk().state(&id)["remote"]["blobId"], dirty["blobId"]);
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(merged));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_merge_write_preserves_the_original_edit() {
    async {
        let (_, b, id) = divergent(BASE, LOCAL, REMOTE).await;
        let before = b.disk().state(&id);
        b.disk().fail_write.set(Some(NOTE));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(LOCAL));
        assert_eq!(b.disk().state(&id), before);
        assert_eq!(b.vault.cursor.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
        assert!(b.disk().journals.borrow().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_rebase_restores_the_full_mutation_then_replays_the_installed_merge() {
    for blocked in [false, true] {
        async {
            let (_, b, id) = divergent(BASE, LOCAL, REMOTE).await;
            if blocked {
                let mut mutation = b.disk().state(&id)["dirty"].clone();
                mutation["status"] = json!("blocked");
                mutation["blockedReason"] = json!("file_too_large");
                mutation["blockedEncryptedSizeBytes"] = json!(1024);
                mutation["blockedMaxFileSizeBytes"] = json!(512);
                store::fixture::apply(
                    b.disk().tables(),
                    json!({"markDirty":{"mutation":mutation}}),
                )
                .unwrap();
            }
            let before = b.disk().state(&id);
            b.disk().fail_rebase.set(true);
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "rebase failed"
            );
            assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
            assert_eq!(b.disk().state(&id), before);
            assert_eq!(b.vault.cursor.get(), 1);
            assert!(b.disk().journals.borrow().contains_key(&id));
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.vault.cursor.get(), 2);
            assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 2);
            assert_eq!(
                b.disk().state(&id)["dirty"]["hash"],
                disk::hash(MERGED.as_bytes())
            );
            assert!(b.disk().journals.borrow().is_empty());
            assert!(b.disk().conflicts.borrow().is_empty());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn interrupted_remote_text_preserves_partial_bytes_and_clears_the_included_edit() {
    async {
        let remote = "A\nb\nC\nd\ne\n";
        let partial = &remote[..remote.len() - 2];
        let (_, b, id) = divergent("a\nb\nc\nd\ne\n", "A\nb\nc\nd\ne\n", remote).await;
        b.disk().truncate_write.set(Some(partial.len()));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(partial));
        assert!(matches!(
            b.disk().journals.borrow()[&id].intent,
            crate::recovery::host::Intent::Download(_)
        ));
        b.vault
            .recover(&b.engine.coordinator().unwrap())
            .await
            .unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(remote));
        let state = b.disk().state(&id);
        assert_eq!(state["remote"]["revision"], 2);
        assert_eq!(state["remote"]["hash"], disk::hash(remote.as_bytes()));
        assert!(state["dirty"].is_null());
        assert_eq!(b.disk().files.borrow().len(), 2);
        let copy = b.disk().conflicts.borrow()[0]
            .conflict_path
            .clone()
            .unwrap();
        assert_eq!(b.disk().text(&copy).as_deref(), Some(partial));
        assert_eq!(b.vault.cursor.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.cursor.get(), 2);
        assert!(b.vault.mutations().await.unwrap().is_empty());
    }
    .now_or_never()
    .unwrap()
}
