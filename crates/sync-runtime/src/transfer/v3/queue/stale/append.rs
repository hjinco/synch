//! A save can reach the source after journaling a download but before
//! replacing the note or moving a conflicting draft out of its way.
use super::*;
use crate::execution::selection::PathFilter;
mod published;

enum SaveBase {
    Journal,
    Original,
    Defer,
}

enum Publication {
    Download(FileDigest),
    Conflict {
        copy: String,
        replacement: Option<FileDigest>,
    },
}

struct Source<'a> {
    old: &'a RemoteRow,
    target: &'a str,
    path: &'a str,
    digest: FileDigest,
    can_extend_source: bool,
    publication: Publication,
}

fn interrupted_source<'a>(state: &'a StateRow, head: &RemoteRow) -> Option<Source<'a>> {
    let old = state.remote.as_ref()?;
    let target = old.path.as_deref()?;
    let remote = old.v3.as_ref()?;
    let local = state.local.as_ref()?;
    let path = local.live_path()?;
    let info = local.v3.as_ref()?;
    let length = info.length?;
    // A zero base is eligible only with a verified conflict journal.
    // recorded_conflict below rejects unrelated creates and vacancies.
    if state.base.revision > 0 && (state.base.deleted || state.base.v3.is_none())
        || state.base.revision == 0 && state.dirty.is_none()
        || old.deleted
        || old.revision <= state.base.revision
        || old.revision > head.revision
        || old.revision == head.revision && old != head
        || old.hash == local.hash
    {
        return None;
    }
    // The pre-move case needs an unambiguous non-empty prefix. A
    // published copy instead proves the entire draft by its digest.
    let moved = old.path != local.path || state.base.path != local.path;
    let can_extend_source = length > 0
        && matches!(info.content_ref, Some(ContentRef::Block(_)))
        && (!moved
            || matches!(
                remote.content_ref,
                Some(ContentRef::Block(_) | ContentRef::Manifest(_))
            ));
    if !can_extend_source && (!moved || info.content_ref.is_none() || remote.content_ref.is_none())
    {
        return None;
    }
    let publication = match &state.dirty {
        Some(pending)
            if pending.queued_block()
                && pending.blocked.is_none()
                && pending.matches_v3_edit(local, &state.base) =>
        {
            let copy = changes::recorded_conflict(state, old)?;
            // A moved replacement can reach the live name before the
            // entry commit. Check it before adopting an apparent append.
            let replacement = if state.base.path != local.path
                && (old.path == state.base.path || target == path)
            {
                Some(FileDigest {
                    length: remote.length?,
                    sha256: crate::execution::mutation::parse_digest(old.hash.as_deref()?).ok()?,
                })
            } else {
                None
            };
            Publication::Conflict { copy, replacement }
        }
        Some(_) => return None,
        None => Publication::Download(download::interrupted_note(state, old)?),
    };
    let digest = FileDigest {
        length,
        sha256: crate::execution::mutation::parse_digest(local.hash.as_deref()?).ok()?,
    };
    Some(Source {
        old,
        target,
        path,
        digest,
        can_extend_source,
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
        // Committing the recorded merge can clear the install index.
        // Keep a newer omitted head discoverable across that write.
        if state.merge_output().is_some() {
            if let Some(old) = &state.remote {
                let Some(path) = old.path.as_deref() else {
                    return Ok(false);
                };
                if self.store.deferred() {
                    let entry = state.entry_id.parse().map_err(H::invalid)?;
                    self.protect_dispatch(replay, entry, path, head).await?;
                } else if old.revision < head.revision {
                    return Ok(false);
                }
            }
            return Ok(true);
        }
        let Some(Source {
            old,
            target,
            path,
            digest,
            can_extend_source,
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
        let mut paths = vec![path];
        let mut incoming = match &publication {
            Publication::Conflict { copy, replacement } => {
                self.protect_dispatch(replay, entry, path, head).await?;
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
                    blocks.admit(path, Direction::Download).await?;
                    return Ok(blocks.host.verification_size(path).await? == Some(digest.length));
                }
                paths.push(copy);
                *replacement
            }
            // Without durable markers the original journal is the only
            // way to rediscover an omitted head after another restart.
            Publication::Download(_) if !self.store.deferred() => return Ok(true),
            Publication::Download(incoming) => Some(*incoming),
        };
        // Lock all names identifying the journal and the next head. The
        // original name may already belong to an independent draft.
        let touched = paths.len();
        if let Publication::Conflict { copy, .. } = &publication {
            for name in [
                state.base.path.as_deref(),
                old.path.as_deref(),
                head.path.as_deref().filter(|_| !head.deleted),
            ]
            .into_iter()
            .flatten()
            {
                if paths.contains(&name) {
                    continue;
                }
                if blocks.host.config_path(name)? != rules::ConfigPath::Ordinary
                    || self.excluded(name).await?
                    || paths
                        .iter()
                        .any(|p| rules::path_alias_key(p) == rules::path_alias_key(name))
                {
                    return Ok(true);
                }
                paths.push(name);
            }
            if state.base.path.as_deref() != Some(path) || target != path {
                blocks.admit(copy, Direction::Download).await?;
                if blocks.host.writer().exists(copy).await? {
                    // Finishing the old installation clears its index.
                    // A newer head must survive another restart even
                    // when the cursor has already passed it.
                    if old.revision == head.revision || self.store.deferred() {
                        Box::pin(self.recover_copy_append(state, entry, &paths, copy, digest))
                            .await?;
                    }
                    return Ok(true);
                }
            }
        }
        // A first-pull draft has no installed base for the scanner to
        // reopen. Recheck the source even when the head hasn't advanced.
        // A newer head goes through recover_install in resolve.
        if state.base.revision == 0 {
            return Ok(old != head || Box::pin(self.recover_install(state, old, head)).await?);
        }
        if !can_extend_source {
            return Ok(true);
        }
        // A clean merge first moves its verified input, then records
        // the expected output. A save can land in the gap between them.
        let source = path;
        let moved = if target != source
            && old.path != state.base.path
            && matches!(publication, Publication::Conflict { .. })
        {
            blocks.admit(source, Direction::Download).await?;
            !blocks.host.writer().exists(source).await?
        } else {
            false
        };
        let path = if moved {
            let Some(info) = old.v3.as_ref() else {
                return Ok(true);
            };
            let (Some(length), Some(hash)) = (info.length, old.hash.as_deref()) else {
                return Ok(true);
            };
            if !rules::is_markdown(source)
                || !state.base.path.as_deref().is_some_and(rules::is_markdown)
            {
                return Ok(true);
            }
            incoming = Some(FileDigest {
                length,
                sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
            });
            target
        } else {
            source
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
                    stages::OperationKind::Metadata(Direction::Download),
                )
                .await?;
            attempt.host.limit_verification(size);
            let guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
            self.check()?;
            for name in &paths {
                attempt.admit(name, Direction::Download).await?;
            }
            let owner = attempt.ownership(entry, &paths).await?;
            attempt.check_generation()?;
            let writer = attempt.host.writer();
            if !owner.permits(&paths[..touched])
                || !owner.permits(&[path])
                || moved && writer.exists(source).await?
                || owner.state.as_ref() != Some(state)
                || !writer.exists(path).await?
            {
                return Ok::<_, H::Error>(None);
            }
            // A completed move can leave the preimage at the target.
            // Never replace its digest with a later save at the source.
            if let Publication::Conflict { copy, .. } = &publication
                && (writer.exists(copy).await?
                    || target != path
                        && !(old.path == state.base.path && owner.recreated_source())
                        && writer.exists(target).await?)
            {
                return Ok(None);
            }
            let Some(file) = attempt
                .read_append(path, size, digest, bytes, exclude)
                .await?
            else {
                return Ok(None);
            };
            // Align an ordinary move on the original base so the merge
            // still precedes conflict policy. Do not restore its remote
            // index over a published file or an unresolved name reuse.
            let base = if !moved || owner.published_source() {
                SaveBase::Journal
            } else if !self.store.deferred() || owner.recreated_source() && old != head {
                SaveBase::Defer
            } else {
                SaveBase::Original
            };
            Ok(Some((file, attempt, guard, base)))
        };

        let exclude = if let Some(interrupted) = incoming.filter(|file| size < file.length) {
            // Never request history for unrelated local bytes. Release
            // both the path lock and the grant before fetching anything.
            let Some((before, _, _, _)) = snapshot(None).await? else {
                return Ok(true);
            };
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
        let Some((file, attempt, _guard, base)) = snapshot(exclude).await? else {
            return Ok(true);
        };
        let mut next: StateInput = state.clone().into();
        // A queued conflict already has a chosen outcome. A clean source
        // must be reconciled against the revision the user actually edited.
        if matches!(base, SaveBase::Defer) {
            return Ok(false);
        }
        if matches!(base, SaveBase::Original) || matches!(publication, Publication::Download(_)) {
            self.protect_dispatch(replay, entry, path, head).await?;
            next.remote = Some(revision::from_base(&state.base));
        }
        attempt.draft_edit(&mut next, entry, path, file).await?;
        attempt.admit(path, Direction::Upload).await?;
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
                    || !matches!(
                        version.content_ref,
                        Some(ContentRef::Block(_) | ContentRef::Manifest(_))
                    )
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
            && matches!(target.payload, Payload::Direct(_) | Payload::Manifest(_));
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
                    manifest: matches!(target.payload, Payload::Manifest(_)),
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
