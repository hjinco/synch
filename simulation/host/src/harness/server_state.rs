use super::*;
use serde_json::json;

#[test]
fn revision_numbers_alone_cannot_prove_the_same_server_contents() -> Result<()> {
    let world = World::pair()?;
    world.write(0, "a.md", b"first")?;
    world.write(0, "b.md", b"other")?;
    world.push(0)?;
    let device = &world.devices[0];
    let heads = world.remote.borrow().heads()?;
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
    let live = world.remote.borrow().heads()?;
    world.delete(0, "gone.md")?;
    world.push(0)?;
    let heads = world.remote.borrow().heads()?;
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
    let remote = world.remote.borrow();
    let engine = remote.engine.as_ref().unwrap();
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
    let result = engine.call(
        peer.peer,
        json!({"op":"commit","data":{"mutations":[request]}}),
    )?;
    assert_eq!(result["results"][0]["code"], "invalid_upload");
    assert_eq!(result["cursor"], 0);
    assert!(engine.heads()?.is_empty());
    Ok(())
}
