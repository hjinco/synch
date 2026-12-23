use super::*;
use serde_json::json;

#[test]
fn revision_numbers_alone_cannot_prove_the_same_server_contents() -> Result<()> {
    let world = World::pair()?;
    world.write(0, "a.md", b"first")?;
    world.write(0, "b.md", b"other")?;
    world.push(0)?;
    let device = &world.devices[0];
    let heads = world.simulation.heads()?;
    assert_eq!(heads.len(), 2);
    let verify = |rows: &[serde_json::Value]| {
        device
            .store
            .verify_heads(rows, &device.vault.files.borrow())
    };
    verify(&heads)?;
    let mut forged = heads.clone();
    forged[0]["contentRef"] = heads[1]["contentRef"].clone();
    assert!(verify(&forged).is_err());
    let mut truncated = heads.clone();
    truncated[0]["rootCipherBytes"] = json!(1);
    assert!(verify(&truncated).is_err());
    assert!(verify(&[heads[0].clone(), heads[0].clone()]).is_err());
    device.vault.put("a.md", b"longer".to_vec());
    assert!(verify(&heads).is_err());
    Ok(())
}

#[test]
fn a_tombstone_cannot_retain_a_live_root_even_on_a_new_replica() -> Result<()> {
    let world = World::pair()?;
    world.write(0, "gone.md", b"first")?;
    world.push(0)?;
    let live = world.simulation.heads()?;
    world.delete(0, "gone.md")?;
    world.push(0)?;
    let heads = world.simulation.heads()?;
    assert_eq!(heads[0]["deleted"], true);
    for device in &world.devices {
        let files = device.vault.files.borrow();
        device.store.verify_heads(&heads, &files)?;
        for field in ["contentRef", "rootCipherBytes"] {
            let mut stale = heads.clone();
            stale[0][field] = live[0][field].clone();
            assert!(device.store.verify_heads(&stale, &files).is_err());
            stale[0].as_object_mut().unwrap().remove(field);
            assert!(device.store.verify_heads(&stale, &files).is_err());
        }
    }
    Ok(())
}

#[test]
fn api_rejects_missing_upload_without_creating_a_head() -> Result<()> {
    let world = World::pair()?;
    let peer = &world.devices[0];
    let mutation = peer.next_id();
    let request = json!({
        "mutationId": mutation,
        "entryId": peer.next_id(),
        "baseRevision": 0,
        "op": "upsert",
        "transferId": mutation,
        "contentRef": {"rootKind": "block", "rootId": peer.next_id()},
        "encryptedMetadata": json!({
            "version": 2, "nonce": "AAECAwQFBgcICQoL", "ciphertext": "dGVzdA=="
        }).to_string()
    });
    let result = peer.probe_commit(request)?;
    assert_eq!(result["results"][0]["code"], "invalid_upload");
    assert_eq!(result["cursor"], 0);
    assert!(world.simulation.heads()?.is_empty());
    Ok(())
}

#[test]
fn direct_seeding_cannot_bypass_the_api() -> Result<()> {
    let world = World::pair()?;
    let device = &world.devices[0];
    let result = world.clock.run(device.seed_note("note.md", vec![1], true));
    assert!(result.is_err());
    assert_eq!(world.cursor(), 0);
    assert!(world.files(0).is_empty());
    assert!(world.simulation.heads()?.is_empty());
    Ok(())
}

#[test]
fn simulations_isolate_keys_peers_and_timelines() -> Result<()> {
    let world = World::pair()?;
    let first = &world.devices[0];
    let isolated = Simulation::new(first.config.clone(), RemoteKind::Memory)?;
    let other = isolated.join()?;
    assert!(isolated.replica(first).is_err());
    assert!(isolated.restart(first).is_err());
    let second = world.simulation.replica(first)?;
    assert_ne!(second.next_id(), first.next_id());
    world.clock.run(first.clock.stat());
    assert_eq!(second.clock.now(), first.clock.now());
    assert!(other.clock.now() < first.clock.now());
    first.vault.put("local.md", vec![0]);
    assert!(second.vault.files.borrow().is_empty());
    Ok(())
}

#[test]
fn old_checkpoints_and_fresh_v3_downloads_verify_the_same_whole_object() -> Result<()> {
    let file = "note.md";
    let (world, [id]) = World::from_legacy([LegacyFile::Stored(file, b"abc")])?;
    world.pull(1)?;
    let heads = world.simulation.heads()?;
    assert_eq!(heads[0]["contentRef"]["rootKind"], "whole");
    assert_eq!(heads[0]["entryId"], id);
    for (peer, device) in world.devices.iter().enumerate() {
        let local = device.store.local_state(file).unwrap();
        assert_eq!(local.has_v3(), peer == 1);
        let files = device.vault.files.borrow();
        let verify = |rows: &[serde_json::Value]| device.store.verify_heads(rows, &files);
        verify(&heads)?;
        let mut forged = heads.clone();
        forged[0]["contentRef"]["rootId"] = json!(device.next_id());
        assert!(verify(&forged).is_err());
        let mut truncated = heads.clone();
        truncated[0]["rootCipherBytes"] = json!(heads[0]["rootCipherBytes"].as_u64().unwrap() - 1);
        assert!(verify(&truncated).is_err());
    }
    world.write(1, file, b"first block")?;
    world.push(1)?;
    let updated = world.simulation.heads()?;
    assert_eq!(updated[0]["entryId"], id);
    assert_eq!(updated[0]["contentRef"]["rootKind"], "block");
    world.pull(0)?;
    world.expect_histories(&[(file, b"first block", &id)])?;
    Ok(())
}

#[test]
fn a_v2_tombstone_can_receive_a_restored_file_as_a_v3_manifest() -> Result<()> {
    let path = "archive.png";
    let (mut world, [id]) = World::from_legacy([LegacyFile::Deleted(path, b"old")])?;
    world.pull(1)?;
    assert_eq!(world.restore_deleted(1, &[(&id, 2)])?, (1, 0));
    // The original device misses the intermediate whole-file restoration.
    let bytes = vec![7; sync_content::v3::MAX_BLOCK + 1];
    world.write(1, path, bytes.as_slice())?;
    world.push(1)?;
    let heads = world.simulation.heads()?;
    assert_eq!(heads[0]["contentRef"]["rootKind"], "manifest");
    world.interrupt(0, Fault::AfterWrite)?;
    assert_eq!(world.checkpoint(0), 2);
    assert!(world.files(0)[path] == bytes);
    let downloads = world.downloads(0);
    assert!(downloads > 0);
    world.pull(0)?;
    assert_eq!(world.downloads(0), downloads);
    world.expect_revision(0, &id, 4, Some(path))?;
    world.expect_histories(&[(path, &bytes, &id)])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_snapshot_cannot_replace_an_active_v3_vault() -> Result<()> {
    let mut world = World::pair()?;
    world.watch(1)?;
    world.stop_watching(1)?;
    world.reopen(1)?;
    assert!(world.seed_legacy(&[("never.md", b"old")]).is_err());
    assert_eq!(world.writes(), (0, 0, 0));
    world.expect_files(&[])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn unsent_edits_are_only_in_the_old_devices_checkpoint() -> Result<()> {
    let (world, [saved, local]) = World::from_legacy([
        LegacyFile::UnsentSave("old.md", b"base", b"modified"),
        LegacyFile::UnsentCreate("new.md", b"private"),
    ])?;
    assert_eq!(world.writes(), (1, 0, 0));
    for id in [&saved, &local] {
        let row = world.devices[0]
            .store
            .checked_records()?
            .into_iter()
            .find(|r| &r.entry_id == id)
            .unwrap();
        let pending = row.pending().unwrap();
        assert!(pending.queued_v2() && pending.v3.is_none());
    }
    world.pull(1)?;
    world.expect_revision(1, &saved, 1, Some("old.md"))?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)["old.md"], b"base");
    assert_eq!(world.files(0)["new.md"], b"private");
    assert_eq!(world.files(0)["old.md"], b"modified");
    Ok(())
}
