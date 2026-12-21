//! A save can reach the source after journaling a download but before
//! replacing the note or moving a conflicting draft out of its way.
use super::*;
use crate::pull::PathFilter;

enum Publication {
    Download(FileDigest),
    Conflict(String),
}

struct Source<'a> {
    path: &'a str,
    digest: FileDigest,
    publication: Publication,
}

fn interrupted_source<'a>(state: &'a StateRow, head: &RemoteRow) -> Option<Source<'a>> {
    let old = state.remote.as_ref()?;
    let local = state.local.as_ref()?;
    let path = local.live_path()?;
    let info = local.v3.as_ref()?;
    let length = info.length?;
    if state.base.deleted
        || state.base.revision == 0
        || state.base.v3.is_none()
        || old.deleted
        || old.v3.is_none()
        || old.revision <= state.base.revision
        || old.revision > head.revision
        || old.revision == head.revision && old != head
        || old.path != local.path
        || state.base.path != local.path
        || old.hash == local.hash
        || !matches!(info.content_ref, Some(ContentRef::Block(_)))
        || length == 0
    {
        return None;
    }
    let publication = match &state.dirty {
        Some(pending)
            if pending.queued_block()
                && pending.blocked.is_none()
                && pending.matches_v3_edit(local, &state.base) =>
        {
            Publication::Conflict(state.conflict_path_for(old)?)
        }
        Some(_) => return None,
        None => Publication::Download(download::interrupted_note(state, old)?),
    };
    let digest = FileDigest {
        length,
        sha256: crate::mutation::parse_digest(local.hash.as_deref()?).ok()?,
    };
    Some(Source {
        path,
        digest,
        publication,
    })
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn refresh_source(
        &self,
        state: &StateRow,
        head: &RemoteRow,
        replay: &mut selection::Replay,
    ) -> Result<bool, H::Error> {
        let Some(Source {
            path,
            digest,
            publication,
        }) = interrupted_source(state, head)
        else {
            return Ok(true);
        };
        let blocks = &self.blocks;
        if !state.keys_available(blocks.version) {
            return Ok(false);
        }
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        // A later rename reserves its destination against new creates,
        // including across a restart before the refreshed draft is applied.
        let claimed = if head.deleted {
            path
        } else {
            head.path
                .as_deref()
                .ok_or_else(|| H::invalid("Missing pending path"))?
        };
        let mut paths = vec![path];
        let incoming = match &publication {
            Publication::Conflict(copy) => {
                self.protect_dispatch(replay, entry, claimed, head.revision)
                    .await?;
                if self.excluded(copy).await? {
                    return Ok(false);
                }
                paths.push(copy);
                None
            }
            // Without durable markers the original journal is the only
            // way to rediscover an omitted head after another restart.
            Publication::Download(_) if !self.store.deferred() => return Ok(true),
            Publication::Download(incoming) => Some(*incoming),
        };
        let Some(size) = blocks.append_size(path, digest.length).await? else {
            return Ok(true);
        };
        // Shorter files may be only a prefix of the replacement.
        if incoming.is_some_and(|file| size < file.length) {
            return Ok(true);
        }
        let Some(bytes) = blocks.move_cost(size) else {
            return Ok(true);
        };
        let mut attempt = blocks
            .reserved(
                path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Metadata { upload: false },
            )
            .await?;
        attempt.host.limit_verification(size);
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: paths.iter().map(|s| s.to_string()).collect(),
        };
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        for name in &paths {
            attempt.admit(name, false).await?;
        }
        if !attempt.still_owned(state, &paths).await? || !attempt.host.writer().exists(path).await?
        {
            return Ok(true);
        }
        if let Publication::Conflict(copy) = &publication
            && attempt.host.writer().exists(copy).await?
        {
            return Ok(true);
        }
        let Some(file) = attempt
            .read_append(path, size, digest, bytes, incoming)
            .await?
        else {
            return Ok(true);
        };
        let mut next: StateInput = state.clone().into();
        // A queued conflict already has a chosen outcome. A clean source
        // must be reconciled against the revision the user actually edited.
        if incoming.is_some() {
            self.protect_dispatch(replay, entry, claimed, head.revision)
                .await?;
            next.remote = Some(revision::from_base(&state.base));
        }
        attempt.draft_edit(&mut next, entry, path, file).await?;
        attempt.admit(path, true).await?;
        attempt
            .write_block(PushWrite::observed(Some(state.clone()), next, false).queue_block())
            .await?;
        Ok(true)
    }
}
