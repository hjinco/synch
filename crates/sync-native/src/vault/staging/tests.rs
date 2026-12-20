use super::*;

#[test]
fn publishing_a_complete_file_needs_no_source_buffer() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let path = "file.bin";
    let ready = Staging::begin(&vault, path, 7)
        .unwrap()
        .append(b"abc")
        .unwrap()
        .append(b"defg")
        .unwrap()
        .finish()
        .unwrap();
    assert!(!dir.path().join(path).exists());
    assert!(ready.install(Publish::Create("item")).unwrap());
    assert_eq!(vault.read_bytes(path).unwrap(), b"abcdefg");

    let ready = Staging::begin(&vault, path, 0).unwrap().finish().unwrap();
    assert_eq!(vault.read_bytes(path).unwrap(), b"abcdefg");
    assert!(ready.install(Publish::Overwrite).unwrap());
    assert_eq!(vault.read_bytes(path).unwrap(), b"");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn incomplete_oversized_and_cancelled_writes_leave_the_destination_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let path = "file.bin";
    fs::write(dir.path().join(path), b"original").unwrap();
    let partial = || {
        Staging::begin(&vault, path, 5)
            .unwrap()
            .append(b"part")
            .unwrap()
    };
    drop(partial());
    assert!(partial().finish().is_err());
    assert!(partial().append(b"ial").is_err());
    drop(partial().append(b"s").unwrap().finish().unwrap());
    assert_eq!(vault.read_bytes(path).unwrap(), b"original");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn a_reused_temporary_name_is_neither_installed_nor_removed() {
    for publish in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "file.bin";
        let ready = vault.stage_bytes(path, b"download").unwrap();
        let tmp = ready.staging.tmp.as_ref().unwrap().path().to_owned();
        fs::rename(&tmp, dir.path().join("moved")).unwrap();
        fs::write(&tmp, b"personal").unwrap();
        if publish {
            assert!(ready.install(Publish::Overwrite).is_err());
        } else {
            drop(ready);
        }
        assert!(!dir.path().join(path).exists());
        assert_eq!(fs::read(tmp).unwrap(), b"personal");
    }
}

#[test]
fn failed_publication_discards_only_the_stage() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let ready = vault.stage_bytes("file.bin", b"download").unwrap();
    let competing = dir.path().join("file.bin");
    fs::create_dir(&competing).unwrap();
    fs::write(competing.join("edit.md"), b"edit").unwrap();
    assert!(ready.install(Publish::Overwrite).is_err());
    assert_eq!(fs::read(competing.join("edit.md")).unwrap(), b"edit");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn a_truncated_stage_cannot_be_published() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let ready = vault.stage_bytes("file.bin", b"download").unwrap();
    ready
        .staging
        .tmp
        .as_ref()
        .unwrap()
        .as_file()
        .set_len(2)
        .unwrap();
    assert!(ready.install(Publish::Create("id")).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn a_replaced_parent_cannot_redirect_publication_or_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let parent = dir.path().join("docs");
    fs::create_dir(&parent).unwrap();
    let ready = vault.stage_bytes("docs/file.bin", b"download").unwrap();
    let tmp = ready.staging.tmp.as_ref().unwrap();
    let unrelated = outside.path().join(tmp.path().file_name().unwrap());
    fs::write(&unrelated, b"editor").unwrap();
    fs::rename(&parent, dir.path().join("moved")).unwrap();
    std::os::unix::fs::symlink(outside.path(), &parent).unwrap();
    assert!(ready.install(Publish::Overwrite).is_err());
    assert!(!outside.path().join("file.bin").exists());
    assert_eq!(fs::read(unrelated).unwrap(), b"editor");
}

#[test]
fn verified_downloads_cross_windows_and_preserve_a_competing_local_create() {
    use futures_executor::block_on;
    use sha2::{Digest, Sha256};
    use sync_content::{blob, crypto::Cipher};
    use zeroize::Zeroizing;

    block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "docs/data.bin";
        let mut body = vec![7; 512 * 1024];
        body.push(9);
        let cipher = Cipher::new(crate::MappedCrypto::default(), Zeroizing::new(vec![4; 32]));
        let encrypted = cipher.encrypt_blob(&body, "id").await.unwrap();
        let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let expected = digest(&body);
        let opened = blob::decrypt(&cipher, &encrypted, "id", Some(&expected), str::to_owned)
            .await
            .unwrap();
        let (_, content) = opened
            .verify(async |bytes| Ok((digest(&bytes), bytes)), || "mismatch")
            .await
            .unwrap();
        let ready = vault.stage_verified(path, &content).await.unwrap();
        assert!(!dir.path().join(path).exists());
        fs::write(dir.path().join(path), b"edit").unwrap();
        assert!(!ready.publish(Publish::Create("id")).await.unwrap());
        assert_eq!(vault.read_bytes(path).unwrap(), b"edit");
        let ready = vault.stage_verified(path, &content).await.unwrap();
        assert!(ready.publish(Publish::Overwrite).await.unwrap());
        assert_eq!(vault.read_bytes(path).unwrap(), body);
        assert_eq!(fs::read_dir(dir.path().join("docs")).unwrap().count(), 1);
    });
}

#[test]
fn streamed_create_keeps_the_install_copy_out_of_the_listing() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    fs::create_dir(dir.path().join("docs")).unwrap();
    let stage = Staging::download(&vault, "docs/file.bin", 8, false)
        .unwrap()
        .append(b"part")
        .unwrap();
    let scratch = stage.tmp.as_ref().unwrap().path().to_owned();
    assert!(scratch.starts_with(dir.path().canonicalize().unwrap().join(".synch")));
    assert!(vault.list().unwrap().is_empty());
    assert_eq!(fs::read_dir(dir.path().join("docs")).unwrap().count(), 0);
    drop(stage);
    assert!(!scratch.exists());
    let adjacent = Staging::download(&vault, "docs/file.bin", 4, true)
        .unwrap()
        .append(b"data")
        .unwrap()
        .finish()
        .unwrap();
    assert!(vault.list().unwrap().is_empty());
    assert!(adjacent.install(Publish::Create("mounted")).unwrap());
    assert_eq!(vault.read_bytes("docs/file.bin").unwrap(), b"data");
}

#[cfg(unix)]
#[test]
fn private_install_directory_cannot_redirect_to_another_folder() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    std::os::unix::fs::symlink(outside.path(), dir.path().join(".synch")).unwrap();
    assert!(Staging::download(&vault, "file.bin", 4, false).is_err());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn restart_reclaims_only_recorded_install_copies_on_both_mount_paths() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("docs")).unwrap();
    let vault = Vault::new(dir.path(), state.path()).unwrap();
    let hash = format!("{:x}", Sha256::digest(b"data"));
    for adjacent in [false, true] {
        let crash = |bytes: &[u8]| {
            let mut stage = Staging::download(&vault, "docs/file.bin", 4, adjacent).unwrap();
            let mut receipt = recovery::JournalEntry::record(&stage, &hash).unwrap();
            let mut tmp = stage.tmp.take().unwrap();
            receipt.copy(bytes, tmp.as_file_mut(), &|| Ok(())).unwrap();
            tmp.disable_cleanup(true);
            receipt.abandon();
            tmp.path().to_owned()
        };
        let partial = crash(b"da");
        let has_created = partial.metadata().unwrap().created().is_ok();
        let complete = crash(b"data");
        let edited = crash(b"edit");
        let truncated = crash(b"data");
        fs::write(&truncated, b"xx").unwrap();
        let replaced = crash(b"da");
        fs::rename(&replaced, replaced.with_extension("old")).unwrap();
        fs::write(&replaced, b"ok").unwrap();
        let foreign = partial.with_file_name(".synch-write-unclaimed");
        fs::write(&foreign, b"data").unwrap();
        let published = dir.path().join("docs/file.bin");
        fs::rename(crash(b"data"), &published).unwrap();
        let reopened = Vault::new(dir.path(), state.path()).unwrap();
        reopened.recover_writes().unwrap();
        reopened.recover_writes().unwrap();
        assert_eq!(partial.exists(), !has_created);
        assert!(!complete.exists());
        assert_eq!(fs::read(edited).unwrap(), b"edit");
        assert_eq!(fs::read(truncated).unwrap(), b"xx");
        assert_eq!(fs::read(replaced).unwrap(), b"ok");
        assert_eq!(fs::read(foreign).unwrap(), b"data");
        assert_eq!(fs::read(&published).unwrap(), b"data");
        fs::remove_file(published).unwrap();
        assert_eq!(fs::read_dir(&vault.download_journal).unwrap().count(), 0);
    }
}
