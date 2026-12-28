use super::*;
use crate::execution::projection::Cast;
use evidence::pull as log;
use sync_core::installation::Install;
use sync_trace::evidence::pull::Method;
use sync_trace::evidence::pull::{Availability, Check, Outcome, PathCheck, Pull, SourceCheck};
mod append;
pub(super) use append::{interrupted_note, verified_append};

enum Publication {
    Verified,
    Declined,
    Deferred,
}

struct Replacement<H: Host> {
    current: Charged<H::Bytes>,
    comparison: Comparison<WriterText<H>>,
    text: WriterText<H>,
}

pub(super) enum Payload {
    Direct(Block),
    Manifest(FileDigest),
    Whole(http::Whole),
}

pub(super) enum InstallBase {
    Lookup,
    Observed(Option<Box<StateRow>>),
}

pub(super) struct Target {
    pub revision: Revision,
    pub path: String,
    pub payload: Payload,
    pub row: RemoteRow,
}

impl Target {
    // A newer revision of the fully installed file at the same name
    // needs no merge, move, dispatch recovery or replay.
    pub(super) fn clean_update(&self, state: &StateRow, key: KeyVersion) -> bool {
        state.dirty.is_none()
            && state.base.revision < self.revision.revision
            && state.base.path == self.row.path
            && state.local.as_ref().is_some_and(|l| !l.deleted)
            && state.editable_v3(key)
    }

    pub(super) fn resources(&self) -> Resources {
        Resources {
            entries: vec![self.row.entry_id.clone()],
            paths: vec![self.path.clone()],
        }
    }
    pub(super) fn length(&self) -> u64 {
        match self.payload {
            Payload::Direct(block) => block.length.into(),
            Payload::Manifest(file) => file.length,
            Payload::Whole(object) => object.length(),
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn authenticate(&self, remote: &Remote) -> Result<Target, H::Error> {
        self.try_authenticate(remote)
            .await?
            .ok_or_else(|| H::invalid("Required revision key or format unavailable"))
    }

    /// A queued read can leave an unsupported revision pending. Single-file
    /// reads still require an authenticated target before returning success.
    pub(super) async fn try_authenticate(
        &self,
        remote: &Remote,
    ) -> Result<Option<Target>, H::Error> {
        if remote.deleted || !sync_platform::is_safe_size(remote.updated_at) {
            return Err(H::invalid("Invalid file revision"));
        }
        let revision = Revision {
            entry_id: remote.entry_id,
            revision: remote.revision,
            op: Operation::Upsert,
            content_ref: Some(remote.content_ref),
        };
        let Some(opened) = self
            .open_metadata(revision, None, &remote.encrypted_metadata)
            .await?
        else {
            return Ok(None);
        };
        if let ContentRef::WholeV2(_) = remote.content_ref {
            return self
                .authenticate_whole(opened, remote.root_cipher_bytes, remote.updated_at)
                .await;
        }
        let file = opened
            .block_file(remote.root_cipher_bytes)
            .map_err(H::invalid)?;
        let meta = opened.meta;
        if meta.content_key_version != Some(self.version) {
            return Ok(None);
        }
        let target = File {
            revision,
            file,
            path: meta.path,
            version: self.version,
        };
        let payload = match remote.content_ref {
            ContentRef::Block(_) => Payload::Direct(target.direct().map_err(H::invalid)?),
            ContentRef::Manifest(_) => Payload::Manifest(file),
            ContentRef::WholeV2(_) => return Err(H::invalid("Expected a v3 root")),
        };
        Ok(Some(Target {
            revision,
            row: target.row(remote.updated_at),
            path: target.path,
            payload,
        }))
    }

    pub(super) fn defer_install_error(
        &self,
        entry: Option<Id>,
        error: &H::Error,
    ) -> Result<bool, H::Error> {
        if let Some(reason) = H::staging_deferral(error) {
            self.pull_entry(entry, Pull::Resource(availability(reason)));
            self.host.installation_deferred(reason)?;
            return Ok(true);
        }
        Ok(self.host.deferred_snapshot(error))
    }

    pub(super) async fn fetch(
        &self,
        remote: &Remote,
        path: &str,
        block: Block,
    ) -> Result<sync_content::blob::VerifiedContent<H::Bytes>, H::Error> {
        let bytes = self.direct_bytes(remote, path, block.id).await?;
        let content = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .open_direct(block, &bytes),
            )
            .await?;
        Ok(content)
    }

    /// The remote side records an interrupted install. Leave the original
    /// base and local ownership unchanged until conditional publication.
    #[cfg(test)]
    pub(super) async fn install(&self, remote: &Remote) -> Result<(), H::Error> {
        self.guarded(self.install_inner(remote)).await
    }

    #[cfg(test)]
    async fn install_inner(&self, remote: &Remote) -> Result<(), H::Error> {
        if self
            .coordinator
            .recovery_pending(&remote.entry_id.to_string())
        {
            return Err(H::invalid("Finish local recovery before installing"));
        }
        let target = self.authenticate(remote).await?;
        match self
            .install_authenticated(remote, &target, false, InstallBase::Lookup)
            .await?
        {
            Installation::Applied => return Ok(()),
            Installation::Deferred | Installation::Collision(_) => {}
            Installation::Recheck(scan) => {
                self.rescan_source(*scan, false).await?;
            }
        }
        Err(H::invalid("File installation unavailable"))
    }

    pub(super) async fn install_authenticated(
        &self,
        remote: &Remote,
        target: &Target,
        read_only: bool,
        base: InstallBase,
    ) -> Result<Installation, H::Error> {
        let result = self.install_target(remote, target, read_only, base).await;
        self.pull_row(&target.row, || {
            Pull::Installation(match &result {
                Ok(Installation::Applied) => Outcome::Applied,
                Ok(Installation::Deferred) => Outcome::Deferred,
                Ok(Installation::Recheck(_)) => Outcome::Recheck,
                Ok(Installation::Collision(_)) => Outcome::Collision,
                Err(_) => Outcome::Failed,
            })
        });
        result
    }

    async fn install_target(
        &self,
        remote: &Remote,
        target: &Target,
        read_only: bool,
        base: InstallBase,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        if let Payload::Whole(object) = target.payload
            && !self.host.can_read_whole(object)
        {
            let reason = if object.fits_buffer() {
                InstallDeferral::UnsupportedWrite
            } else {
                InstallDeferral::BufferUnavailable
            };
            self.pull_row(&target.row, || Pull::Resource(availability(reason)));
            self.host.installation_deferred(reason)?;
            return Ok(Installation::Deferred);
        }
        self.admit(path, Direction::Download).await?;
        let observed = match base {
            InstallBase::Lookup => store::by_id(self.tables, remote.entry_id.to_string())
                .await
                .map_err(Into::into)?
                .map(|record| record.state()),
            InstallBase::Observed(state) => state.map(|s| *s),
        };
        // The plan can predate a save. Only a scheduled pull may consume
        // a pending mutation as an authenticated echo of a previous upload.
        if read_only && observed.as_ref().is_some_and(|state| state.dirty.is_some()) {
            return Err(H::invalid(crate::session::PENDING_CHANGES));
        }
        if observed
            .as_ref()
            .is_some_and(|s| !s.keys_available(self.version))
        {
            return Ok(Installation::Deferred);
        }
        let Some(mut cost) = self.install_cost(target, observed.as_ref()).await? else {
            self.pull_row(&target.row, || Pull::Resource(Availability::Unavailable));
            return Ok(Installation::Deferred);
        };
        // A save after publication may be larger than either version
        // used to price the download. Grow only the snapshot grant. The
        // installed length still bounds verification of the original file.
        if cost.snapshot
            && !read_only
            && let Some(journal) = &observed
            && let Some(append) = self.pending_append(journal, &target.row).await?
        {
            let Some(movement) = self.move_cost(append.size) else {
                self.pull_row(&target.row, || Pull::Resource(Availability::Unavailable));
                return Ok(Installation::Deferred);
            };
            cost.bytes = cost.bytes.max(movement.bytes);
        }
        let mut attempt = self
            .reserved(
                path,
                cost.bytes,
                cost.purpose,
                stages::OperationKind::Download {
                    manifest: matches!(remote.content_ref, ContentRef::Manifest(_)),
                    snapshot: cost.snapshot,
                },
            )
            .await
            .inspect_err(|_| {
                self.pull_row(&target.row, || Pull::Resource(Availability::Failed));
            })?;
        self.pull_row(&target.row, || Pull::Resource(Availability::Reserved));
        attempt.host.limit_verification(cost.verification_limit);
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(
                attempt.install_reserved(remote, target, observed, cost, read_only),
            ))
            .await
    }

    pub(super) fn can_install(&self, row: &RemoteRow, previous: Option<u64>) -> bool {
        let (Some(path), Some(info)) = (row.path.as_deref(), row.v3.as_ref()) else {
            return false;
        };
        !self.coordinator.recovery_pending(&row.entry_id)
            && info.length.is_some_and(|length| {
                self.host.writes(path).installs(
                    path,
                    info.content_ref,
                    length,
                    previous,
                    self.host.reader(),
                )
            })
    }

    async fn install_reserved(
        &self,
        remote: &Remote,
        target: &Target,
        observed: Option<StateRow>,
        cost: pricing::DownloadCost,
        read_only: bool,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        let row = target.row.clone();
        let resources = target.resources();
        let guard = self.coordinator.acquire(&resources).await;
        self.admit(path, Direction::Download).await?;
        // Independent installs can share this lookup before issuing a GET.
        // Keep the path lock and the full reservation while peers prepare.
        let owner = self.ownership(remote.entry_id, &[path]).await?;
        if self.coordinator.recovery_pending(&row.entry_id) {
            self.pull_row(&row, || Pull::Owner(PathCheck::RecoveryPending));
            return Ok(Installation::Deferred);
        }
        if !read_only
            && observed.is_none()
            && let Some(draft) = owner.local_draft()
            && draft.local.as_ref().and_then(Row::live_path) == Some(path)
            && self.host.config_path(path)? == rules::ConfigPath::Ordinary
        {
            // Release this download's grant and lock before pricing a conflict.
            return Ok(Installation::Collision(Box::new(draft.clone())));
        }
        if !owner.exclusive() || owner.state != observed {
            self.pull_row(&row, || {
                Pull::Owner(if !owner.exclusive() {
                    PathCheck::Occupied
                } else {
                    PathCheck::Changed
                })
            });
            return Ok(Installation::Deferred);
        }
        self.pull_row(&row, || Pull::Owner(PathCheck::Owned));
        let old = owner.state;
        let install = crate::execution::observation::installation(
            old.as_ref(),
            &row,
            &remote.encrypted_metadata,
            |base, known, local, result| {
                let observe = || log::installation(base, known, local, result);
                if let Some(old) = &old {
                    self.pull_state(old, observe);
                } else {
                    self.pull_row(&row, observe);
                }
            },
        )
        .map_err(H::invalid)?;
        #[cfg(feature = "test-support")]
        self.planned_row(&row.entry_id, install);
        let replay = match install {
            Install::Installed => return Ok(Installation::Applied),
            Install::Acknowledge => {
                let journal = old.ok_or_else(|| H::invalid("Missing dispatch journal"))?;
                self.observe_edit(&journal, || sync_trace::evidence::push::Push::ExactEcho);
                self.acknowledge(journal, row, remote.entry_id, Confirmation::Pull(None))
                    .await?;
                return Ok(Installation::Applied);
            }
            Install::Download => false,
            Install::Recover => true,
        };
        // An interrupted copy can leave a short prefix or an unrelated edit.
        // Only a verified revision can finish the journal.
        let previous = old.as_ref().and_then(installed_file);
        if cost.snapshot != matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. })) {
            return Ok(Installation::Deferred);
        }
        // Use the admitted stat even for legacy rows without a stored size.
        let prior_length = previous.map(|_| cost.verification_limit);
        let supported = self.can_install(&row, prior_length);
        use sync_core::planner::pull::install::{Download, Live, Next};
        let plan = Download {
            replay,
            installed_source: previous.is_some(),
            supported,
            read_only,
        };
        let exists = (supported || replay) && self.host.writer().exists(path).await?;
        let can_verify = replay
            && exists
            && self
                .host
                .reader()
                .is_some_and(|r| r.verifies(target.length()));
        let mut next = plan.inspect(exists, can_verify);
        self.pull_row(&row, || {
            log::download(plan, Check::Inspect { exists, can_verify }, next)
        });
        loop {
            #[cfg(feature = "test-support")]
            self.planned_row(&row.entry_id, next);
            next = match next {
                Next::VerifyJournal => {
                    // Replay may see either side of an interrupted replacement.
                    let mut live = self.host.clone();
                    live.limit_verification(target.length().max(cost.verification_limit));
                    let hash = if live.fits_verification(path).await? {
                        Some(
                            self.stage(ResourceStage::ReadAndHash, live.local_hash(path))
                                .await?,
                        )
                    } else {
                        None
                    };
                    let prior = previous.and_then(|r| r.hash.as_deref());
                    let target = row.hash.as_deref();
                    let observed = Live::compare(hash.as_deref(), target, prior);
                    let step = plan.observed(observed);
                    self.pull_row(&row, || {
                        log::download(plan, Check::Observed(observed.cast()), step)
                    });
                    step
                }
                Next::CheckSource => {
                    let fits = self.host.fits_verification(path).await?;
                    let step = plan.checked(fits);
                    self.pull_row(&row, || log::download(plan, Check::Checked { fits }, step));
                    step
                }
                Next::AlreadyInstalled => {
                    self.admit(path, Direction::Download).await?;
                    if self.coordinator.recovery_pending(&row.entry_id) {
                        self.pull_row(&row, || Pull::Owner(PathCheck::RecoveryPending));
                        return Ok(Installation::Deferred);
                    }
                    self.persist(old, installed(row)).await?;
                    return Ok(Installation::Applied);
                }
                Next::RecoverAppend => {
                    let Some(journal) = old else {
                        return Ok(Installation::Deferred);
                    };
                    return Box::pin(self.recover_append(journal, target, cost)).await;
                }
                Next::Recheck => return Ok(Installation::changed(old)),
                Next::Defer => return Ok(Installation::Deferred),
                Next::Unsupported => {
                    self.host
                        .installation_deferred(InstallDeferral::UnsupportedWrite)?;
                    return Ok(Installation::Deferred);
                }
                Next::Fetch => break,
            };
        }
        let block = match target.payload {
            Payload::Direct(block)
                if prior_length.is_none_or(|old| {
                    manifest::Writes::direct_text(path, old, self.host.reader())
                }) =>
            {
                block
            }
            _ => {
                return self
                    .install_staged(target, remote, old, prior_length, replay, guard)
                    .await;
            }
        };
        drop(guard);
        self.pull_row(&row, || Pull::Fetching);
        let fetched = self.fetch(remote, path, block).await;
        self.pull_row(&row, || Pull::Fetched {
            verified: fetched.is_ok(),
        });
        let content = fetched?;
        let _slot = self
            .batches
            .as_ref()
            .and_then(|_| self.pipeline.as_ref()?.batch_slot());
        let plain = self.grant()?.hold(content.bytes().capacity_bytes())?;
        let _guard = self.coordinator.acquire(&resources).await;
        self.admit(path, Direction::Download).await?;
        if self.snapshot(remote.entry_id, path).await? != old {
            self.pull_row(&row, || Pull::Owner(PathCheck::Changed));
            return Err(H::invalidated(TransferChange::Destination));
        }
        if self.coordinator.recovery_pending(&row.entry_id) {
            self.pull_row(&row, || Pull::Owner(PathCheck::RecoveryPending));
            return Ok(Installation::Deferred);
        }
        self.publish(path, old, row, prior_length, replay, (content, plain))
            .await
    }

    /// Buffered hosts can complete a write after another editor has saved.
    /// Verify the live result before acknowledging this revision.
    pub(super) async fn verified_install(
        &self,
        row: &RemoteRow,
        path: &str,
    ) -> Result<bool, H::Error> {
        match self.host.reader() {
            None => return Ok(false),
            Some(manifest::Reader::Snapshot { .. }) => {}
            Some(_) => return Ok(true),
        }
        self.admit(path, Direction::Download).await?;
        let Some(length) = row.v3.as_ref().and_then(|v| v.length) else {
            return Ok(false);
        };
        let mut live = self.host.clone();
        live.limit_verification(length);
        Ok(live.writer().exists(path).await?
            && live.fits_verification(path).await?
            && row.hash.as_ref() == Some(&live.local_hash(path).await?))
    }

    async fn publish(
        &self,
        path: &str,
        old: Option<StateRow>,
        row: RemoteRow,
        prior_length: Option<u64>,
        replay: bool,
        (content, hold): (sync_content::blob::VerifiedContent<H::Bytes>, Hold),
    ) -> Result<Installation, H::Error> {
        let writer = self.host.writer();
        let expected = old.as_ref().and_then(installed_file);
        if !self.can_install(&row, prior_length) {
            return Ok(Installation::Deferred);
        }
        let mut intent = install_intent(old.as_ref(), &row.entry_id);
        intent.remote = Some(row.clone());
        let mut already_installed = false;
        let mut previous = None;
        if self.stage(ResourceStage::Disk, writer.exists(path)).await? {
            if !replay && expected.is_none() {
                return Ok(Installation::Deferred);
            }
            let snapshot = self
                .stage(ResourceStage::ReadAndHash, async {
                    self.admit(path, Direction::Download).await?;
                    let limit = prior_length.unwrap_or(content.bytes().len() as u64);
                    let Some(current) = self.host.replacement_source(path, limit).await? else {
                        return Ok(None);
                    };
                    let hash = digest(&FileDigest::from_buffer(&current).sha256);
                    Ok(Some((current, hash)))
                })
                .await?;
            let Some((current, hash)) = snapshot else {
                self.pull_row(&row, || Pull::Source(SourceCheck::Unverified));
                return Ok(Installation::changed(old));
            };
            if replay && row.hash.as_ref() == Some(&hash) {
                self.pull_row(&row, || Pull::Source(SourceCheck::MatchesTarget));
                already_installed = true;
            } else if rules::supports_text_replacement(path)
                && expected.is_some_and(|l| {
                    !l.deleted
                        && l.path.as_ref() == row.path.as_ref()
                        && l.hash.as_ref() == Some(&hash)
                        && intent.base.hash == l.hash
                        && !intent.base.deleted
                })
            {
                let Some(comparison) = self.host.comparison(path, &current)? else {
                    return Ok(Installation::Deferred);
                };
                self.pull_row(&row, || Pull::Source(SourceCheck::MatchesPrior));
                previous = Some(Replacement::<H> {
                    current: self.grant()?.track(current)?,
                    comparison,
                    text: H::decode_replacement(content.bytes())?,
                });
            } else {
                self.pull_row(&row, || Pull::Source(SourceCheck::Changed));
                return Ok(Installation::changed(old));
            }
        } else if expected.is_some() {
            self.pull_row(&row, || Pull::Source(SourceCheck::Missing));
            return Ok(Installation::Deferred);
        }
        self.admit(path, Direction::Download).await?;
        if self.coordinator.recovery_pending(&row.entry_id)
            || (!already_installed && !self.can_install(&row, prior_length))
        {
            return Ok(Installation::Deferred);
        }
        let prior = old.as_ref().and_then(|s| s.remote.clone());
        self.persist(old, intent.clone().into()).await?;
        if !already_installed {
            // Keep the path lock and byte grant, but release disk and CPU
            // capacity while waiting for either journal transaction.
            let write =
                self.write_direct(path, &intent, &row, prior_length, previous, (content, hold));
            match self.stage(ResourceStage::ReadAndHash, write).await? {
                Publication::Verified => {}
                Publication::Deferred => return Ok(Installation::Deferred),
                Publication::Declined => {
                    return Ok(Installation::retry(
                        prior.and_then(|r| Rescan::declined(intent, r)),
                    ));
                }
            }
        }
        self.admit(path, Direction::Download).await?;
        if self.coordinator.recovery_pending(&row.entry_id) {
            self.pull_row(&row, || Pull::Owner(PathCheck::RecoveryPending));
            return Ok(Installation::Deferred);
        }
        let revision = row.revision;
        self.persist(Some(intent), installed(row)).await?;
        self.host
            .file_completed(Direction::Download, path, Operation::Upsert, revision);
        Ok(Installation::Applied)
    }

    async fn write_direct(
        &self,
        path: &str,
        intent: &StateRow,
        row: &RemoteRow,
        prior_length: Option<u64>,
        previous: Option<Replacement<H>>,
        (content, hold): (sync_content::blob::VerifiedContent<H::Bytes>, Hold),
    ) -> Result<Publication, H::Error> {
        let writer = self.host.writer();
        self.admit(path, Direction::Download).await?;
        if !self.can_install(row, prior_length) {
            return Ok(Publication::Deferred);
        }
        sync_vault_io::parents(writer, path).await?;
        self.admit(path, Direction::Download).await?;
        if !self.can_install(row, prior_length) {
            return Ok(Publication::Deferred);
        }
        let result = if let Some(old) = previous {
            if !self.still_owned(intent, &[path]).await? {
                return Ok(Publication::Deferred);
            }
            self.check(path, Direction::Download)?;
            let write = self.writing(intent, path, Method::Replace, None);
            write.optional(
                writer
                    .replace_held(
                        path,
                        &old.comparison.expected(&*old.current),
                        &old.text,
                        hold,
                    )
                    .await,
            )?
        } else {
            // A direct mobile writer already reads the destination back.
            // Give it the authenticated digest to check there.
            if matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
                && let Some(hash) = &row.hash
            {
                let write = self.writing(intent, path, Method::Create, None);
                if let Some(verified) = write.optional(
                    writer
                        .create_verified_held(path, content.bytes(), hash, hold.clone())
                        .await,
                )? {
                    return Ok(if verified {
                        Publication::Verified
                    } else {
                        Publication::Declined
                    });
                }
                // Storage probing can outlive a session or a rule change.
                self.admit(path, Direction::Download).await?;
                if !self.can_install(row, prior_length) {
                    return Ok(Publication::Deferred);
                }
            }
            let operation = self.host.uuid()?.to_string();
            let write = self.writing(intent, path, Method::Create, None);
            write.optional(
                writer
                    .create_held(path, content.bytes(), &operation, hold)
                    .await,
            )?
        };
        drop(content);
        if result != Some(true) {
            return Ok(Publication::Declined);
        }
        // A save after successful publication can be based on the new
        // revision. Keep its journal until the installation is resolved.
        if !self.verified_install(row, path).await? {
            return Ok(Publication::Deferred);
        }
        Ok(Publication::Verified)
    }
}

fn availability(reason: InstallDeferral) -> Availability {
    match reason {
        InstallDeferral::DiskFull => Availability::DiskPressure,
        InstallDeferral::UnsupportedWrite => Availability::Unsupported,
        InstallDeferral::BufferUnavailable => Availability::Unavailable,
    }
}
