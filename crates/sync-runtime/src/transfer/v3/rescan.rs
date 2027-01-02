//! A failed conditional write can leave a journal ahead of the installed
//! base. Only a live, changed source from this attempt can reopen that base.
//! A missing file could be a capture in progress, never infer a deletion.
use super::*;
use sync_trace::evidence::{Subject, push::Push};

#[derive(Debug)]
pub(super) enum Installation {
    Applied,
    Deferred,
    Recheck(Box<Rescan>),
    Collision(Box<StateRow>),
}

impl Installation {
    pub(super) fn changed(state: Option<StateRow>) -> Self {
        Self::retry(state.and_then(Rescan::source))
    }

    pub(super) fn retry(scan: Option<Box<Rescan>>) -> Self {
        scan.map_or(Self::Deferred, Self::Recheck)
    }
}

#[derive(Debug)]
pub(super) struct Rescan {
    observed: StateRow,
    previous: RemoteRow,
}

impl Rescan {
    pub(super) fn source(state: StateRow) -> Option<Box<Self>> {
        let previous = state.remote.clone()?;
        Self::declined(state, previous)
    }

    pub(super) fn declined(observed: StateRow, previous: RemoteRow) -> Option<Box<Self>> {
        let base = &observed.base;
        let local = observed.local.as_ref()?;
        // A queued rename owns the new local name. Never reopen an
        // ambiguous earlier install or a dispatched upload.
        if !base.matches_live_source(&previous)
            || local.deleted
            || local.path != base.path && observed.dirty.is_none()
            || local.hash.is_none()
            || observed
                .dirty
                .as_ref()
                .is_some_and(|p| !p.queued_block() || p.blocked.is_some())
        {
            return None;
        }
        Some(Box::new(Self { observed, previous }))
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    /// Called after releasing the old grant and locks. A larger save needs
    /// its own admission. Recheck the entry and both names after waiting.
    pub(super) async fn rescan_source(
        &self,
        scan: Rescan,
        read_only: bool,
    ) -> Result<Option<String>, H::Error> {
        let Rescan { observed, previous } = scan;
        let Some(path) = observed.local.as_ref().and_then(|l| l.path.clone()) else {
            return Ok(None);
        };
        let path = path.as_str();
        let entry = observed.entry_id.parse().map_err(H::invalid)?;
        let base = observed.base.path.clone();
        let mut paths = vec![path];
        if let Some(base) = base.as_deref()
            && base != path
        {
            paths.push(base);
        }
        // A tombstone can follow an unseen rename. Its final name no
        // longer belongs to this entry and may already have a new owner.
        if let Some(to) = observed
            .remote
            .as_ref()
            .filter(|r| !r.deleted)
            .and_then(|r| r.path.as_deref())
            && !paths.contains(&to)
        {
            paths.push(to);
        }
        let resources = Resources {
            entries: vec![observed.entry_id.clone()],
            paths: paths.iter().map(|s| s.to_string()).collect(),
        };
        let mut restored = observed.clone();
        restored.remote = Some(previous.clone());
        if let Some(local) = &mut restored.local {
            local.local_mtime = None;
        }
        {
            // Retract only this attempt's intent before waiting for another
            // grant. Even a canceled or outgrown read leaves the base editable
            // and forces a fresh hash on the next ordinary scan.
            let _guard = self.coordinator.acquire(&resources).await;
            self.admit(path, Direction::Download).await?;
            let owner = self.ownership(entry, &paths).await?;
            if !owner.permits(&[path])
                || owner.state.as_ref() != Some(&observed)
                || !self.host.writer().exists(path).await?
            {
                return Ok(None);
            }
            if restored != observed {
                let op = Op::RestoreSource {
                    observed: Box::new(observed),
                    previous: Box::new(previous),
                    source_draft: owner.into_source_draft(),
                };
                self.check_generation()?;
                if !store::run(self.tables, op).await.map_err(Into::into)? {
                    return Ok(None);
                }
            }
        }
        // Replicas cannot create uploads. Leave legacy edits to the legacy
        // scan so it can prepare them against their original blob identity.
        if read_only || !restored.editable_v3(crate::VAULT_KEY_VERSION) {
            return Ok(None);
        }
        self.refresh_edit(restored, path, resources).await
    }

    // Reuse the same admission and ownership checks for a late save
    // after either a failed installation or a rejected upload.
    pub(super) async fn refresh_edit(
        &self,
        restored: StateRow,
        path: &str,
        resources: Resources,
    ) -> Result<Option<String>, H::Error> {
        let entry = restored.entry_id.parse().map_err(H::invalid)?;
        let base = restored.base.path.clone();
        let Some(size) = self.host.verification_size(path).await? else {
            return Ok(None);
        };
        let Some((mut attempt, cost)) = self
            .reserve_edit(
                &restored,
                path,
                self.verification_cost(path, size),
                stages::OperationKind::Metadata(Direction::Download),
            )
            .await?
        else {
            return Ok(None);
        };
        attempt.host.limit_verification(cost.verification_limit);
        let _guard = self.coordinator.acquire(&resources).await;
        attempt.admit(path, Direction::Download).await?;
        let owner = attempt
            .ownership(entry, &[path, base.as_deref().unwrap_or(path)])
            .await?;
        if !owner.permits(&[path])
            || owner.state.as_ref() != Some(&restored)
            || !attempt.host.writer().exists(path).await?
            || !attempt.host.fits_verification(path).await?
        {
            return Ok(None);
        }
        let (hash, length) = attempt
            .stage(ResourceStage::ReadAndHash, attempt.host.local_digest(path))
            .await?;
        if length > sync_content::v3::MAX_FILE
            || restored.local.as_ref().and_then(|l| l.hash.as_ref()) == Some(&hash)
        {
            return Ok(None);
        }
        let mut next: StateInput = restored.clone().into();
        let file = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(&hash).map_err(H::invalid)?,
        };
        attempt.draft_edit(&mut next, entry, path, file).await?;
        attempt.admit(path, Direction::Download).await?;
        let intent = self.observe_edit(&restored, || Push::Refresh);
        self.next_edit(intent, next.dirty.as_ref());
        let result = attempt
            .write_block(PushWrite::observed(Some(restored), next, false).queue_block())
            .await;
        if intent.is_some() {
            self.push_note(
                Subject::default().because(intent),
                if result.is_ok() {
                    Push::Refreshed
                } else {
                    Push::RefreshUnknown
                },
            );
        }
        result?;
        Ok(Some(path.to_owned()))
    }
}
