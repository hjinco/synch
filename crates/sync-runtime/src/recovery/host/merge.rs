use super::*;

/// Only these two milestones are written to disk. Replay infers a completed
/// rebase from the entry store, without introducing another journal format.
pub(super) enum MergeMarker {
    Prepared,
    Installed,
}

pub(super) async fn save_merge<E, B>(
    host: &impl JournalIo<E, B>,
    intent: &MergeIntent,
    marker: MergeMarker,
) -> Result<(), E> {
    let mut intent = intent.clone();
    intent.installed = match marker {
        MergeMarker::Prepared => None,
        MergeMarker::Installed => Some(true),
    };
    host.for_write()?
        .put_journal(&Stored {
            intent: Intent::Merge(intent),
            source: None,
            target: None,
        })
        .await
}

/// A rejected write may have changed the file. Only cancel the journal when
/// storage confirms that the comparison failed before it wrote anything.
pub(crate) async fn replace_text<H: FileIo + JournalIo<H::Error, H::Bytes>>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    bytes: &H::Bytes,
    transfer: &H::Transfer,
    intent: Option<&MergeIntent>,
) -> Result<bool, H::Error> {
    if let Some(intent) = intent {
        save_merge(host, intent, MergeMarker::Prepared).await?;
    }
    let installed = host
        .run_stage(
            transfer,
            "write",
            replace(host, path, source, bytes),
            |written| *written,
        )
        .await?;
    if !installed {
        if let Some(intent) = intent {
            host.for_write()?.remove_journal(&intent.entry_id).await?;
        }
        return Ok(false);
    }
    if let Some(intent) = intent {
        save_merge(host, intent, MergeMarker::Installed).await?;
    }
    Ok(true)
}

/// Records a merge as installed locally and rebased for upload.
pub(crate) async fn commit_merge<E>(
    host: &impl EntryWrites<E>,
    intent: &MergeIntent,
) -> Result<(), E> {
    let m = &intent.mutation;
    host.for_write()?
        .run(Op::ApplyRemote(remote(&intent.base())))
        .await?;
    let mutation = Mutation {
        base_v3: None,
        v3: None,
        mutation_id: m.mutation_id.clone(),
        entry_id: intent.entry_id.clone(),
        op: Operation::Upsert,
        status: None,
        blocked_reason: None,
        blocked_encrypted_size_bytes: None,
        blocked_max_file_size_bytes: None,
        base_revision: m.base_revision,
        base_blob_id: Some(m.base_blob_id.clone()),
        base_hash: Some(m.base_hash.clone()),
        blob_id: Some(m.blob_id.clone()),
        hash: Some(m.hash.clone()),
        encrypted_metadata: m.encrypted_metadata.clone(),
        created_at: m.created_at,
    };
    host.for_write()?
        .run(Op::MarkDirty {
            mutation,
            require_base_blob: true,
        })
        .await?;
    host.for_write()?
        .run(Op::ApplyLocal(Row {
            v3: None,
            entry_id: intent.entry_id.clone(),
            path: Some(intent.path.clone()),
            revision: None,
            deleted: false,
            blob_id: Some(m.blob_id.clone()),
            hash: Some(m.hash.clone()),
            updated_at: m.created_at,
            local_mtime: None,
            local_size: None,
        }))
        .await
}
