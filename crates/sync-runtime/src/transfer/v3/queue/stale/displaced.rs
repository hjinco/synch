//! A remote edit can win a race against a deletion. Free the remote
//! owner's name without giving it the contents of the local replacement.
use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn restore_displaced_move(
        &self,
        deletion: &StateRow,
        path: &str,
        head: &RemoteRow,
        replay: &mut selection::Replay,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let invalid = || H::invalid("Invalid displaced move");
        let entry = deletion.entry_id.parse().map_err(H::invalid)?;
        let snapshot = blocks.ownership(entry, &[path]).await?;
        let Some(moved) = snapshot.replacing_move() else {
            return Ok(true);
        };
        let original = moved.base.path.as_deref().ok_or_else(invalid)?;
        let recovery = moved.displacement(blocks.vault, entry);
        // A remote delete or a move elsewhere releases the name, unless
        // the adapter has already started to restore the displaced file.
        let occupied = !head.deleted && head.path.as_deref() == Some(original);
        if recovery.is_none() && (head.deleted || !occupied && head.path.as_deref() != Some(path)) {
            return Ok(true);
        }
        if snapshot.state.as_ref() != Some(deletion)
            || self.read_only
            || rules::path_alias_key(original) == rules::path_alias_key(path)
            || blocks.coordinator.recovery_pending(&moved.entry_id)
        {
            return Ok(false);
        }
        for name in [path, original] {
            if blocks.host.config_path(name)? != rules::ConfigPath::Ordinary
                || blocks.host.exclusion(name).await?.excluded()
            {
                return Ok(false);
            }
        }
        blocks.admit(original, Direction::Upload).await?;
        blocks.admit(path, Direction::Download).await?;
        let writer = blocks.host.writer();
        let slot = match recovery {
            Some(slot) => slot,
            None => u32::from(
                occupied
                    || writer.exists(original).await?
                    || store::local_at(blocks.tables, original)
                        .await
                        .map_err(Into::into)?
                        .is_some(),
            ),
        };
        self.protect_dispatch(replay, entry, path, head).await?;
        self.displace(entry, Some(deletion), moved, path, slot)
            .await
    }

    // A deferred, authenticated claim protects the path across restarts.
    // A local draft has no server-backed name, so it always needs a copy.
    pub(in crate::transfer::v3::queue) async fn displace(
        &self,
        entry: Id,
        deletion: Option<&StateRow>,
        moved: &StateRow,
        path: &str,
        slot: u32,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let invalid = || H::invalid("Invalid displaced move");
        let writer = blocks.host.writer();
        let recovery = moved.displacement(blocks.vault, entry);
        let name = moved.displacement_path(slot).ok_or_else(invalid)?;
        let destination = name.as_str();
        if !rules::portable(destination) || blocks.host.exclusion(destination).await?.excluded() {
            return Ok(false);
        }
        if !blocks.host.writes(path).rename || !blocks.host.writes(destination).rename {
            return Ok(false);
        }
        let local = moved.local.as_ref().ok_or_else(invalid)?;
        let hash = local.hash.as_deref().ok_or_else(invalid)?;
        let length = pricing::previous_length(local).ok_or_else(invalid)?;
        let operation = moved
            .dirty
            .as_ref()
            .ok_or_else(invalid)?
            .mutation_id
            .parse()
            .map_err(H::invalid)?;
        let limit =
            if recovery.is_some() && !blocks.host.has_displacement_capture(operation).await? {
                length.max(
                    blocks
                        .host
                        .verification_size(destination)
                        .await?
                        .unwrap_or(0),
                )
            } else {
                length
            };
        let Some(cost) = blocks.move_cost(limit) else {
            return Ok(false);
        };
        let attempt = blocks.reserve_move(path, Direction::Download, cost).await?;
        let resources = Resources {
            entries: vec![entry.to_string(), moved.entry_id.clone()],
            paths: vec![path.to_owned(), destination.to_owned()],
        };
        let _guard = blocks.coordinator.acquire(&resources).await;
        let verified = async |expected: &StateRow| {
            self.check()?;
            attempt.admit(path, Direction::Download).await?;
            attempt.admit(destination, Direction::Upload).await?;
            if deletion.is_none() {
                let owners = attempt
                    .read_owners(vec![
                        Lookup::LocalPath(path.into()),
                        Lookup::RemotePath(path.into()),
                        Lookup::LocalPath(destination.into()),
                        Lookup::RemotePath(destination.into()),
                    ])
                    .await?;
                self.check()?;
                return Ok(
                    matches!(owners[0].as_slice(), [r] if r.state() == *expected)
                        && owners[1].is_empty()
                        && owners[2].is_empty()
                        && owners[3].iter().all(|r| r.state() == *expected)
                        && !blocks.coordinator.recovery_pending(&expected.entry_id)
                        && !blocks.coordinator.recovery_pending(&entry.to_string()),
                );
            }
            let current = attempt.ownership(entry, &[path, destination]).await?;
            Ok::<_, H::Error>(
                current.state.as_ref() == deletion && current.replacing_move() == Some(expected),
            )
        };
        if !verified(moved).await? {
            return Ok(false);
        }
        let journal = if recovery.is_some() {
            moved.clone()
        } else {
            if !writer.exists(path).await? || writer.exists(destination).await? {
                blocks.coordinator.request_rescan();
                return Ok(false);
            }
            let Some(proposal) =
                PushWrite::prepare_displacement(moved.clone(), blocks.vault, entry, slot)
            else {
                return Ok(false);
            };
            attempt.advance(proposal).await?
        };
        if !verified(&journal).await? {
            return Ok(false);
        }
        let _hold = self.events.hold([path, destination]);
        let plan = Displacement {
            owner: entry,
            slot,
            operation,
            path,
            destination,
            hash,
            length,
        };
        let outcome = plan.apply(&attempt, &journal, recovery.is_some()).await?;
        if !verified(&journal).await? {
            return Ok(false);
        }
        plan.finish(&attempt, journal, outcome).await
    }
}

enum Outcome {
    Published(FileDigest),
    Occupied,
    Recheck,
    Deferred,
}

struct Displacement<'a> {
    owner: Id,
    slot: u32,
    operation: Id,
    path: &'a str,
    destination: &'a str,
    hash: &'a str,
    length: u64,
}

impl Displacement<'_> {
    async fn finish<H: Host, T: Tables<Error: Into<H::Error>>>(
        &self,
        blocks: &Blocks<'_, H, T>,
        journal: StateRow,
        outcome: Outcome,
    ) -> Result<bool, H::Error> {
        let invalid = || H::invalid("Invalid displaced move");
        let _rescan =
            (!matches!(outcome, Outcome::Deferred)).then(|| blocks.rescan_after_dispatch());
        let file = match outcome {
            Outcome::Published(file) => file,
            Outcome::Recheck => {
                // No capture is pending. A deletion or a same-stat save
                // must be visible to the next ordinary scan.
                let mut restored: StateInput = journal.clone().into();
                restored.local.as_mut().ok_or_else(invalid)?.local_mtime = None;
                blocks
                    .write_block(PushWrite::observed(Some(journal), restored, false).queue_block())
                    .await?;
                return Ok(false);
            }
            Outcome::Occupied => {
                let (redirect, _) = PushWrite::prepare_displacement(
                    journal,
                    blocks.vault,
                    self.owner,
                    self.slot.checked_add(1).ok_or_else(invalid)?,
                )
                .ok_or_else(invalid)?;
                blocks.write_block(redirect).await?;
                return Ok(false);
            }
            Outcome::Deferred => return Ok(false),
        };
        let mut next = match &journal.remote {
            Some(remote) => installed(remote.clone()),
            None if journal.base.revision == 0 && self.slot > 0 => {
                store::Record::empty(journal.entry_id.clone())
                    .state()
                    .into()
            }
            None => return Err(invalid()),
        };
        let edited = self.slot != 0 || journal.base.hash.as_deref() != Some(&digest(&file.sha256));
        if edited {
            blocks
                .draft_edit(
                    &mut next,
                    journal.entry_id.parse().map_err(H::invalid)?,
                    self.destination,
                    file,
                )
                .await?;
        }
        let write = PushWrite::observed(Some(journal), next, false);
        blocks
            .write_block(if edited { write.queue_block() } else { write })
            .await?;
        // A save at the vacated name must be scanned independently
        // before it can be replaced with the incoming revision.
        Ok(!blocks.host.writer().exists(self.path).await?)
    }

    async fn apply<H: Host, T: Tables<Error: Into<H::Error>>>(
        &self,
        blocks: &Blocks<'_, H, T>,
        journal: &StateRow,
        recovery: bool,
    ) -> Result<Outcome, H::Error> {
        let host = &blocks.host;
        let writer = host.writer();
        let from = self.path;
        let to = self.destination;
        if recovery {
            let captured = host.has_displacement_capture(self.operation).await?;
            let source = writer.exists(from).await?;
            if writer.exists(to).await? {
                if !host.fits_verification(to).await? {
                    return Ok(if captured {
                        Outcome::Occupied
                    } else {
                        Outcome::Deferred
                    });
                }
                let (hash, length) = blocks
                    .stage(ResourceStage::ReadAndHash, host.local_digest(to))
                    .await?;
                if hash != self.hash {
                    // A capture proves that an occupied destination is
                    // independent. Keep it, then resume at a different name.
                    if captured {
                        return Ok(Outcome::Occupied);
                    }
                    // A still-intact source means the move never ran.
                    // Once published, both names can be independently edited.
                    if source
                        && host.fits_verification(from).await?
                        && blocks
                            .stage(ResourceStage::ReadAndHash, host.local_hash(from))
                            .await?
                            == self.hash
                    {
                        return Ok(Outcome::Recheck);
                    }
                }
                if !captured {
                    // After publication the user can edit the destination
                    // or recreate the source before the state write.
                    if length > sync_content::v3::MAX_FILE {
                        return Ok(Outcome::Deferred);
                    }
                    return Ok(Outcome::Published(FileDigest {
                        length,
                        sha256: crate::execution::mutation::parse_digest(&hash)
                            .map_err(H::invalid)?,
                    }));
                }
            } else if !source && !captured {
                return Ok(Outcome::Recheck);
            }
        }
        // Use a stable local operation for the adapter's capture.
        // Revision zero cannot collide with a real server revision.
        let revision = Revision {
            entry_id: self.operation,
            revision: 0,
            op: Operation::Upsert,
            content_ref: None,
        };
        if blocks
            .stage(ResourceStage::ReadAndHash, async {
                blocks
                    .writing(
                        journal,
                        from,
                        sync_trace::evidence::pull::Method::Move,
                        Some(to),
                    )
                    .verified(host.move_checked(from, Some(to), self.hash, revision).await)
            })
            .await?
        {
            Ok(Outcome::Published(FileDigest {
                length: self.length,
                sha256: crate::execution::mutation::parse_digest(self.hash).map_err(H::invalid)?,
            }))
        } else if !host.has_displacement_capture(self.operation).await?
            && writer.exists(from).await?
        {
            Ok(Outcome::Recheck)
        } else {
            Ok(Outcome::Deferred)
        }
    }
}
