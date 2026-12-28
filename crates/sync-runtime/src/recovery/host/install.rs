use super::*;
use crate::execution::effects;
use sync_trace::evidence::{Detail, Subject, legacy::Legacy, pull::Method};

/// Verified remote content to use as the new revision or merge base.
pub(crate) struct DownloadRevision {
    pub entry_id: String,
    pub revision: u64,
    pub updated_at: f64,
    pub blob: Blob,
}

/// A pulled file to install through a journal.
pub(crate) struct Download<'a, B, T> {
    pub revision: &'a DownloadRevision,
    pub path: &'a str,
    pub previous: Option<&'a Blob>,
    pub transfer: &'a T,
    pub ciphertext: Option<&'a B>,
}

pub(crate) struct InstallPlan<'a, B> {
    pub trace: &'a sync_trace::Scope,
    pub expected: Option<&'a str>,
    pub pending: Option<&'a str>,
    /// Keep the current bytes for a conditional text replacement.
    pub text: bool,
    pub capture_id: Option<&'a str>,
    /// The local text a clean merge matched.
    pub merge_source: Option<&'a B>,
    pub local_path: Option<&'a str>,
}

struct Target<'a, H: FileIo> {
    trace: &'a sync_trace::Scope,
    method: Method,
    files: Files<'a, H>,
    path: &'a str,
    entry_id: &'a str,
}

impl<H: FileIo + JournalIo<H::Error, H::Bytes>> Destination for Target<'_, H> {
    type Error = H::Error;
    async fn unchanged(&self, expected: Option<&str>) -> Result<bool, H::Error> {
        match self.files.read_hash(self.path).await {
            Ok(hash) => Ok(hash.as_deref() == expected),
            Err(error) if self.files.host.is_changed(&error) => Ok(false),
            Err(error) => Err(error),
        }
    }
    fn writing(&self) -> Option<effects::Write<'_>> {
        self.trace.enabled().then(|| {
            effects::Write::begin(
                self.trace,
                Subject::file(self.entry_id).at(self.path),
                self.method,
                None,
            )
        })
    }
    fn check_publish(&self) -> Result<(), H::Error> {
        self.files.host.for_write().map(drop)
    }
    async fn cancel(&self) -> Result<(), H::Error> {
        let result = self
            .files
            .host
            .for_write()?
            .remove_journal(self.entry_id)
            .await;
        self.trace
            .note(Subject::file(self.entry_id).at(self.path), || {
                Detail::Legacy(Legacy::Cancelled(effects::completion(&result)))
            });
        result
    }
}

/// Record the intent independently of how the replacement is staged. Only
/// a text comparison needs to keep the original plaintext alive.
struct Journaled<'a, B> {
    operation: String,
    captured: Option<&'a str>,
    text: Option<B>,
}

async fn journal<'a, H: FileIo + JournalIo<H::Error, H::Bytes> + BlobIo>(
    files: &Files<'_, H>,
    write: &Download<'_, H::Bytes, H::Transfer>,
    plan: &InstallPlan<'a, H::Bytes>,
) -> Result<Option<Journaled<'a, H::Bytes>>, H::Error> {
    let host = files.host;
    let path = write.path;
    let revision = write.revision;
    let capture = match plan.capture_id {
        Some(id) => Some((
            id,
            plan.expected
                .ok_or_else(|| H::invalid("Missing attachment digest"))?,
        )),
        None => None,
    };
    let (source, source_ciphertext, text) = match (capture, plan.expected) {
        (None, Some(hash)) => {
            let Some(source) = capture_source(files, write.previous, path, hash, plan.text).await?
            else {
                return Ok(None);
            };
            (Some(source.blob), source.ciphertext, source.text)
        }
        _ => (None, None, None),
    };
    let ciphertext = write.ciphertext.filter(|_| capture.is_none());
    if let Some(ciphertext) = ciphertext {
        files.reservation.retain(ciphertext.len() as f64 * 2.0)?;
    }
    let journal_id = match capture {
        Some((id, _)) => id.to_owned(),
        None => host.uuid()?,
    };
    let intent = DownloadIntent {
        kind: DownloadKind::Download,
        entry_id: revision.entry_id.clone(),
        path: path.into(),
        local_path: plan
            .local_path
            .filter(|local| *local != path)
            .map(Into::into),
        revision: revision.revision,
        remote_updated_at: revision.updated_at,
        journal_id: journal_id.clone(),
        created_at: host.now(),
        captured_hash: capture.map(|(_, hash)| hash.to_owned()),
        source,
        target: revision.blob.clone(),
        pending_mutation_id: plan.pending.map(Into::into),
        displaced: None,
        extra: Map::new(),
    };
    let destination = host.for_write()?;
    let scope = plan.trace;
    let cause = scope.note(
        Subject {
            file: Some(&revision.entry_id),
            edit: plan.pending,
            ..Subject::path(path)
        },
        || Detail::Legacy(Legacy::Journal),
    );
    let result = destination
        .put_journal(&Stored {
            intent: Intent::Download(intent),
            source: source_ciphertext,
            target: ciphertext.cloned(),
        })
        .await;
    if cause.is_some() {
        scope.note(Subject::default().because(cause), || {
            Detail::Legacy(Legacy::Journaled(effects::completion(&result)))
        });
    }
    result?;
    Ok(Some(Journaled {
        operation: journal_id,
        captured: capture.map(|(_, hash)| hash),
        text,
    }))
}

/// V2 needs the complete verified buffer for text comparisons and hosts
/// that capture the original attachment. Ordinary installs consume a stage.
pub(crate) async fn install_download<H: FileIo + JournalIo<H::Error, H::Bytes> + BlobIo>(
    host: &H,
    write: Download<'_, H::Bytes, H::Transfer>,
    content: &blob::VerifiedContent<H::Bytes>,
    plan: InstallPlan<'_, H::Bytes>,
    reservation: &H::Reservation,
) -> Result<bool, H::Error> {
    let files = Files {
        host,
        reservation: reservation.clone(),
    };
    let Some(saved) = journal(&files, &write, &plan).await? else {
        return Ok(false);
    };
    let path = write.path;
    let revision = write.revision;
    let compare = match (plan.merge_source, saved.text.as_ref()) {
        (Some(source), _) => Some(source),
        (None, Some(text))
            if sync_vault_io::can_replace_text(host, path, text, content.bytes())? =>
        {
            Some(text)
        }
        _ => None,
    };
    let target = Target {
        trace: plan.trace,
        method: if plan.expected.is_some() {
            Method::Replace
        } else {
            Method::Create
        },
        files,
        path,
        entry_id: &revision.entry_id,
    };
    let apply = async {
        if let Some(expected) = saved.captured {
            // Recheck after persisting the intent. The host checks again
            // *after* moving the file to close the final check/write race.
            let installed = target.unchanged(Some(expected)).await?
                && target
                    .publish(host.for_write()?.replace_attachment(
                        &saved.operation,
                        path,
                        expected,
                        &revision.blob.hash,
                        content,
                        reservation,
                    ))
                    .await?;
            return target.finish(installed).await;
        }
        if let Some(source) = compare {
            let installed = target
                .publish(replace(host, path, source, content.bytes()))
                .await?;
            return target.finish(installed).await;
        }
        let precondition = match (plan.expected, host.creates_atomically()) {
            (None, true) => Install::Create(&saved.operation),
            (expected, _) => Install::Verify(expected),
        };
        let staged = host.for_write()?.stage_verified(path, content).await?;
        install(&target, staged, precondition).await
    };
    host.run_stage(write.transfer, "write", apply, |written| *written)
        .await
}

pub(super) struct CapturedSource<B> {
    blob: Blob,
    ciphertext: Option<B>,
    text: Option<B>,
}

/// Only a conditional text replacement keeps the original plaintext alive.
pub(super) async fn capture_source<H: FileIo + BlobIo>(
    files: &Files<'_, H>,
    previous: Option<&Blob>,
    path: &str,
    expected: &str,
    text: bool,
) -> Result<Option<CapturedSource<H::Bytes>>, H::Error> {
    let host = files.host;
    let Some((hash, bytes)) = files.read_file(path).await? else {
        return Ok(None);
    };
    if hash != expected {
        return Ok(None);
    }
    if let Some(previous) = previous
        && previous.hash == hash
        && let Some((Some(cached), _)) = host.cached(&previous.blob_id).await?
        && cached == hash
    {
        return Ok(Some(CapturedSource {
            blob: previous.clone(),
            ciphertext: None,
            text: text.then_some(bytes),
        }));
    }
    let blob_id = host.uuid()?;
    files.reservation.retain(bytes.len() as f64 * 4.0)?;
    let sealed = files
        .reservation
        .pin()?
        .scope(host.cipher().encrypt_blob(&bytes, &blob_id))
        .await
        .map_err(|error| error.into_host(H::invalid))?;
    Ok(Some(CapturedSource {
        blob: Blob { blob_id, hash },
        ciphertext: Some(sealed),
        text: text.then_some(bytes),
    }))
}
