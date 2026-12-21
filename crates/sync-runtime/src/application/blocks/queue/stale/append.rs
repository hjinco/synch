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
        download: Option<(&Remote, &Target)>,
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
                    // PreferRemote can finish this exact replay without
                    // touching a copy if the source is still in place.
                    // The move rechecks both its hash and the live policy
                    // under the path lock. A later head needs copy recovery.
                    if state.remote.as_ref() != Some(head)
                        || blocks.host.conflict_policy()?.preserve_copy(true)
                    {
                        return Ok(false);
                    }
                    blocks.admit(path, false).await?;
                    return Ok(blocks.host.verification_size(path).await? == Some(digest.length));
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
        let Some(bytes) = blocks.move_cost(size) else {
            return Ok(true);
        };
        let resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: paths.iter().map(|s| s.to_string()).collect(),
        };
        // Keep the verified source locked through the conditional write.
        // A short save may require two snapshots, one on each side of a GET.
        let snapshot = async |exclude: Option<FileDigest>| {
            let mut attempt = blocks
                .reserved(
                    path,
                    bytes,
                    Purpose::Other,
                    stages::OperationKind::Metadata { upload: false },
                )
                .await?;
            attempt.host.limit_verification(size);
            let guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
            self.check()?;
            for name in &paths {
                attempt.admit(name, false).await?;
            }
            if !attempt.still_owned(state, &paths).await?
                || !attempt.host.writer().exists(path).await?
            {
                return Ok::<_, H::Error>(None);
            }
            if let Publication::Conflict(copy) = &publication
                && attempt.host.writer().exists(copy).await?
            {
                return Ok(None);
            }
            let Some(file) = attempt
                .read_append(path, size, digest, bytes, exclude)
                .await?
            else {
                return Ok(None);
            };
            Ok(Some((file, attempt, guard)))
        };

        let exclude = if let Some(interrupted) = incoming.filter(|file| size < file.length) {
            // Never request history for unrelated local bytes. Release
            // both the path lock and the grant before fetching anything.
            let Some((before, _, _)) = snapshot(None).await? else {
                return Ok(true);
            };
            let old = state.remote.as_ref().unwrap();
            let Some(prefix) = self
                .incoming_prefix(entry, old, interrupted, download, size)
                .await?
            else {
                return Ok(true);
            };
            if before == prefix {
                return Ok(true);
            }
            Some(prefix)
        } else {
            incoming
        };
        let Some((file, attempt, _guard)) = snapshot(exclude).await? else {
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

    async fn incoming_prefix(
        &self,
        entry: Id,
        old: &RemoteRow,
        interrupted: FileDigest,
        download: Option<(&Remote, &Target)>,
        size: u64,
    ) -> Result<Option<FileDigest>, H::Error> {
        let blocks = &self.blocks;
        let retained;
        let original;
        let (remote, target) =
            if let Some(current) = download.filter(|(r, _)| r.revision == old.revision) {
                current
            } else if let Some(version) = blocks
                .find_version(
                    entry,
                    |v| v.source_revision == old.revision,
                    || self.check(),
                )
                .await?
            {
                if version.op != Operation::Upsert
                    || !matches!(version.content_ref, Some(ContentRef::Block(_)))
                {
                    return Ok(None);
                }
                retained = version.retained(entry).map_err(H::invalid)?;
                let Some(authenticated) = blocks.try_authenticate(&retained).await? else {
                    return Ok(None);
                };
                original = authenticated;
                (&retained, &original)
            } else if let Some(later) = download {
                later
            } else {
                return Ok(None);
            };
        let row = &target.row;
        let same_note = row.entry_id == old.entry_id
            && row.path == old.path
            && matches!(target.payload, Payload::Direct(_));
        let exact = remote.revision == old.revision;
        if exact {
            // History timestamps can differ, but the authenticated content
            // descriptor must still match the journal.
            if !same_note
                || row.revision != old.revision
                || row.v3 != old.v3
                || row.hash != old.hash
                || target.length() != interrupted.length
            {
                return Err(H::invalid("Interrupted download revision changed"));
            }
        } else if !same_note
            || row.revision <= old.revision
            || target.length() < interrupted.length
            || target.length() == interrupted.length && row.hash != old.hash
        {
            return Ok(None);
        }
        let Some(bytes) = target
            .buffered_peak(None)
            .map(|cost| cost + target.length())
            .filter(|n| blocks.host.budget().fits_bulk(*n))
        else {
            return Ok(None);
        };
        let attempt = blocks
            .reserved(
                &target.path,
                bytes,
                Purpose::Other,
                stages::OperationKind::Download {
                    manifest: false,
                    snapshot: false,
                },
            )
            .await?;
        self.check()?;
        let body = attempt.verified_bytes(remote, target).await?;
        self.check()?;
        // History may coalesce consecutive saves. Only a full digest match
        // proves the later body contains the entire interrupted revision.
        if !exact && FileDigest::of(&body[..interrupted.length as usize]) != interrupted {
            return Ok(None);
        }
        Ok(Some(FileDigest::of(&body[..size as usize])))
    }
}
