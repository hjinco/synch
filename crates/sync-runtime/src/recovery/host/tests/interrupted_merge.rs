use super::*;

const LOCAL: &str = "Title\n\nlocal line\n";
const MERGED: &str = "원격 제목\n\nlocal line\n";
const COPY: &str = "note.sync-conflict-20260102-030405.md";

fn interrupted_merge(length: usize) -> Journals<Fake> {
    let mut host = Fake::new(&[("note.md", LOCAL)]);
    let mut intent = merge_intent();
    intent.source_hash = sha256(LOCAL.as_bytes());
    intent.mutation.hash = sha256(MERGED.as_bytes());
    host.tables
        .blobs
        .get_mut()
        .insert("remote".into(), Some(intent.mutation.base_hash.clone()));
    crate::store::fixture::apply(&host.tables, json!({"reconcile":[{
        "entryId":"note",
        "local":{
            "entryId":"note", "path":"note.md", "hash":intent.source_hash,
            "blobId":"local", "deleted":false, "updatedAt":1
        },
        "dirty":{
            "entryId":"note", "mutationId":"local-edit", "baseRevision":2, "op":"upsert",
            "blobId":"local", "hash":intent.source_hash, "encryptedMetadata":"sealed", "createdAt":1
        }
    }]})).unwrap();
    let source = LOCAL.as_bytes().to_vec();
    let merged = MERGED.as_bytes().to_vec();
    let staged = intent.staged.as_mut().unwrap();
    staged.source_ciphertext =
        STANDARD.encode(run(host.cipher.encrypt_blob(&source, &staged.source_blob_id)).unwrap());
    staged.merged_ciphertext =
        STANDARD.encode(run(host.cipher.encrypt_blob(&merged, &intent.mutation.blob_id)).unwrap());
    *host.torn.borrow_mut() = Some(merged[..length].to_vec());
    assert_eq!(
        run(replace_text(
            &host,
            "note.md",
            &source,
            &merged,
            &(),
            Some(&intent)
        )),
        Err(Error::Invalid("interrupted write".into()))
    );
    Journals::new(host)
}

fn replay(journals: &Journals<Fake>) -> Result<bool, Error> {
    run(crate::recovery::recover(
        &Coordinator::default(),
        &NoOwners,
        &journals,
    ))
}

fn assert_recovered(host: &Fake, partial: usize, body: &str) {
    assert_eq!(host.files.borrow().len(), 2);
    assert_eq!(host.files.borrow()[COPY], MERGED.as_bytes()[..partial]);
    assert_eq!(host.text("note.md").as_deref(), Some(body));
    assert!(host.journals.borrow().is_empty());
    let row: Value = run(host.query(Query::State("note".into()))).unwrap();
    assert_eq!(row["remote"]["revision"], 3);
    assert_eq!(row["dirty"]["baseRevision"], 3);
    assert_eq!(row["dirty"]["hash"], sha256(body.as_bytes()));
    assert_eq!(row["local"]["hash"], sha256(body.as_bytes()));
}

#[test]
fn another_interruption_reuses_the_copy_of_the_ambiguous_prefix() {
    for length in [0, 2, 8] {
        let journals = interrupted_merge(length);
        journals.host.fail_replace.set(true);
        assert_eq!(
            replay(&journals),
            Err(Error::Invalid("interrupted write".into()))
        );
        assert!(journals.host.journals.borrow().contains_key("note"));
        replay(&journals).unwrap();
        assert_recovered(&journals.host, length, MERGED);
    }
}

#[test]
fn an_edit_after_install_is_rebased_without_creating_another_copy() {
    let journals = interrupted_merge(2);
    journals.host.fail_remote.set(true);
    assert_eq!(
        replay(&journals),
        Err(Error::Store("interrupted commit".into()))
    );
    assert_eq!(journals.host.text("note.md").as_deref(), Some(MERGED));
    let edited = format!("{MERGED}later edit\n");
    journals
        .host
        .files
        .borrow_mut()
        .insert("note.md".into(), edited.as_bytes().to_vec());
    replay(&journals).unwrap();
    assert_recovered(&journals.host, 2, &edited);
}

#[test]
fn edit_before_install_confirmation_keeps_the_merge_as_a_copy_across_cleanup_retries() {
    let journals = interrupted_merge(2);
    let host = &journals.host;
    let latest = "independent edit";
    host.files
        .borrow_mut()
        .insert("note.md".into(), latest.as_bytes().to_vec());
    host.fail_cleanup.set(true);
    assert_eq!(
        replay(&journals),
        Err(Error::Store("cleanup interrupted".into()))
    );
    let before: Value = run(host.query(Query::State("note".into()))).unwrap();
    assert_eq!(before["dirty"]["hash"], sha256(latest.as_bytes()));
    assert_eq!(before["dirty"]["baseRevision"], 3);
    replay(&journals).unwrap();
    let after: Value = run(host.query(Query::State("note".into()))).unwrap();
    assert_eq!(after, before);
    assert!(host.journals.borrow().is_empty());
    assert_eq!(host.files.borrow().len(), 2);
    assert_eq!(host.text("note.md").as_deref(), Some(latest));
    assert_eq!(host.text(COPY).as_deref(), Some(MERGED));
}
