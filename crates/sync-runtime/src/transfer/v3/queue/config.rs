//! Managed settings use one remote identity per path. A restore never
//! inherits authority over a note or another category after a remote move.
use super::{replacement::Replacement, *};
use crate::execution::selection::{PathFilter, PullStore};
use manifest::Stage;
use sync_resources::transfer::Direction;
use sync_rules::ConfigPath;

#[derive(PartialEq, Eq, Clone, Copy)]
pub(super) enum Mode {
    Pull,
    Missing,
    Explicit,
}

#[derive(PartialEq)]
struct Owners {
    current: Option<StateRow>,
    draft: Option<StateRow>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    // The IDs are local hints. Pin a fresh snapshot and authenticate the
    // actual revision before using its path, root or size.
    pub(in crate::transfer::v3) async fn restore_settings(
        &self,
        ids: &[String],
        automatic: bool,
    ) -> Result<usize, H::Error> {
        self.blocks
            .guarded(async {
                let cursor = self.store.cursor().await?;
                let mut target_cursor = None;
                let mut replay = selection::Replay::load(self, false).await?;
                let mut count = 0;
                for batch in ids.chunks(PAGE) {
                    let page = self
                        .list(
                            &Request {
                                since_cursor: 0,
                                target_cursor,
                                after: None,
                                limit: PAGE,
                                entry_ids: Some(batch.to_vec()),
                            },
                            cursor,
                        )
                        .await?;
                    if page.has_more || page.entries.len() != batch.len() {
                        return Err(H::invalid("Incomplete settings snapshot"));
                    }
                    target_cursor = Some(page.target_cursor);
                    replay.begin(self, &page.entries).await?;
                    for item in page.entries {
                        self.check()?;
                        let entry = item.entry_id;
                        if self.blocks.coordinator.recovery_pending(&entry.to_string()) {
                            continue;
                        }
                        let ok = if item.deleted {
                            !automatic && self.apply_tombstone(item, &mut replay, true).await?
                        } else {
                            let Some(remote) = item.live() else { continue };
                            let Some(target) = self.blocks.try_authenticate(&remote).await? else {
                                continue;
                            };
                            let mode = if automatic {
                                Mode::Missing
                            } else {
                                Mode::Explicit
                            };
                            self.install_config(&remote, target, mode).await?
                        };
                        if ok {
                            replay.applied(entry);
                            count += 1;
                        }
                    }
                    self.finish_page(&mut replay).await?;
                }
                Ok(count)
            })
            .await
    }

    pub(super) async fn install_config(
        &self,
        remote: &Remote,
        target: Target,
        mode: Mode,
    ) -> Result<bool, H::Error> {
        let revision = target.revision;
        let path = target.path.clone();
        let result = match self.install_setting(remote, target, mode).await {
            Err(error)
                if mode == Mode::Pull
                    && self
                        .blocks
                        .defer_install_error(Some(revision.entry_id), &error)? =>
            {
                Installation::Deferred
            }
            result => result?,
        };
        let applied = self
            .finish_install(result, revision, self.read_only || mode != Mode::Pull)
            .await?;
        if !applied && mode == Mode::Pull {
            self.protect_uninstalled_path(revision, path).await?;
        }
        Ok(applied)
    }

    async fn install_setting(
        &self,
        remote: &Remote,
        target: Target,
        mode: Mode,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        let entry = remote.entry_id;
        let blocks = &self.blocks;
        let host = &blocks.host;
        if host.config_path(path)? != ConfigPath::Enabled || self.excluded(path).await? {
            return Ok(Installation::Deferred);
        }
        blocks.admit(path, Direction::Download).await?;
        let mut resources = target.resources();
        let Some(owners) = self.config_owners(entry, path).await? else {
            return Ok(Installation::Deferred);
        };
        let Owners { current, draft } = &owners;
        if let Some(old) = current {
            if old.dirty.is_some() && (mode != Mode::Pull || self.read_only) {
                return Ok(Installation::Deferred);
            }
            let same = revision::same_revision(&old.base, &target.row).map_err(H::invalid)?;
            if same
                && (mode == Mode::Pull
                    || old
                        .local
                        .as_ref()
                        .is_some_and(|l| !l.deleted && l.hash == target.row.hash))
            {
                return Ok(Installation::Applied);
            }
            if old
                .remote
                .as_ref()
                .is_some_and(|r| r.revision > remote.revision)
            {
                return Err(H::invalid("Stale settings revision"));
            }
        }
        if let Some(local) = draft {
            if self.read_only || mode != Mode::Pull {
                return Ok(Installation::Deferred);
            }
            resources.entries.push(local.entry_id.clone());
        }
        let blocked = || {
            resources
                .entries
                .iter()
                .any(|id| blocks.coordinator.recovery_pending(id))
        };
        let local = current
            .as_ref()
            .or(draft.as_ref())
            .and_then(|s| s.local.as_ref());
        let exists = host.writer().exists(path).await?;
        if mode == Mode::Missing && !local.is_some_and(|l| l.deleted)
            || !exists && local.is_some_and(|l| !l.deleted)
            || !matches!(host.reader(), Some(manifest::Reader::Snapshot { .. }))
            || !matches!(host.writes(path).manifest, Some(manifest::Sink::Buffered))
            || matches!(target.payload, Payload::Whole(obj) if !host.can_read_whole(obj))
        {
            return Ok(Installation::Deferred);
        }
        let previous = if exists {
            let Some(size) = host.verification_size(path).await? else {
                return Ok(Installation::Deferred);
            };
            Some(size)
        } else {
            None
        };
        let Some(cost) = blocks.download_cost(&target, previous, Purpose::Other) else {
            return Ok(Installation::Deferred);
        };
        let mut attempt = blocks
            .reserved(
                path,
                cost.bytes,
                cost.purpose,
                stages::OperationKind::Download {
                    manifest: matches!(target.payload, Payload::Manifest(_)),
                    snapshot: true,
                },
            )
            .await?;
        attempt.host.limit_verification(cost.verification_limit);
        let blocks = &attempt;
        let expected = if exists {
            let hash = blocks
                .stage(ResourceStage::ReadAndHash, blocks.host.local_hash(path))
                .await?;
            Some(hash)
        } else {
            None
        };
        // Publication can outlive its entry transaction. A changed or
        // reappeared file can only be acknowledged if it already matches.
        // Some v2 roots supply a digest only after the verified download.
        let verify_only =
            exists && local.map_or(self.read_only, |l| l.deleted || l.hash != expected);
        if verify_only && target.row.hash.is_some() && target.row.hash != expected {
            return Ok(Installation::changed(owners.current));
        }
        let (stage, hash) = blocks
            .prepare_replacement(remote, &target, &target.path)
            .await?;
        if verify_only && expected.as_ref() != Some(&hash) {
            return Ok(Installation::changed(owners.current));
        }
        let mut row = target.row.clone();
        row.hash = Some(hash.clone());
        let _guard = blocks.coordinator.acquire(&resources).await;
        self.check()?;
        blocks.admit(path, Direction::Download).await?;
        if self.config_owners(entry, path).await?.as_ref() != Some(&owners) {
            return Ok(Installation::Deferred);
        }
        let _events = self.events.hold([path.as_str()]);
        if expected.as_ref() != Some(&hash) {
            let op = blocks.host.uuid()?;
            let applied = blocks
                .stage(ResourceStage::ReadAndHash, async {
                    if expected.is_none() {
                        sync_vault_io::parents(blocks.host.writer(), path).await?;
                    }
                    let ready = async {
                        self.check()?;
                        blocks.admit(path, Direction::Download).await?;
                        Ok(
                            self.config_owners(entry, path).await?.as_ref() == Some(&owners)
                                && blocks.host.config_path(path)? == ConfigPath::Enabled,
                        )
                    };
                    let host = &blocks.host;
                    use sync_trace::evidence::{Subject, pull::Method};
                    let write = crate::execution::effects::Write::begin(
                        blocks.coordinator.trace(),
                        Subject::file(&target.row.entry_id).at(path),
                        if expected.is_some() {
                            Method::Replace
                        } else {
                            Method::Create
                        },
                        None,
                    );
                    write.conditional(match stage {
                        Replacement::Direct(s) => {
                            s.publish(host, path, expected.as_deref(), op, ready).await
                        }
                        Replacement::Manifest(s) => {
                            s.publish(host, path, expected.as_deref(), op, ready).await
                        }
                        Replacement::Whole(s) => {
                            s.publish(host, path, expected.as_deref(), op, ready).await
                        }
                    })
                })
                .await?;
            if !applied {
                if blocked() {
                    return Ok(Installation::Deferred);
                }
                return Ok(Installation::changed(owners.current));
            }
        } else {
            drop(stage);
        }
        if !blocks
            .stage(
                ResourceStage::ReadAndHash,
                blocks.verified_install(&row, path),
            )
            .await?
        {
            return Ok(Installation::changed(owners.current));
        }
        blocks.admit(path, Direction::Download).await?;
        if blocked() {
            return Ok(Installation::Deferred);
        }
        let Owners { current, draft } = owners;
        let mut writes = Vec::new();
        if let Some(draft) = draft {
            writes.push(PushWrite::retire_draft(draft));
        }
        writes.push(PushWrite::observed(current, installed(row), false));
        Ok(if blocks.write_set(writes).await? {
            Installation::Applied
        } else {
            Installation::Deferred
        })
    }

    async fn config_owners(&self, entry: Id, path: &str) -> Result<Option<Owners>, H::Error> {
        let id = entry.to_string();
        let rows = store::read_checked(
            self.blocks.tables,
            &[
                Lookup::Id(id.clone()),
                Lookup::LocalPath(path.into()),
                Lookup::RemotePath(path.into()),
            ],
        )
        .await
        .map_err(Into::into)?;
        let mut current = None;
        let mut draft = None;
        for record in rows.into_iter().flatten() {
            if record.is_dirty() && !record.has_pending()
                || [
                    record.local_path.as_deref(),
                    record.remote_path.as_deref(),
                    record.base_path.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|p| p != path)
            {
                return Ok(None);
            }
            let state = record.state();
            if !state.keys_available(self.blocks.version) {
                return Ok(None);
            }
            if record.entry_id == id {
                current = Some(state);
            } else if !record.remote_known
                && record.base_revision == 0
                && state.dirty.as_ref().is_some_and(|p| p.queued_upsert())
            {
                draft = Some(state);
            } else {
                return Ok(None);
            }
        }
        let coordinator = &self.blocks.coordinator;
        if coordinator.recovery_pending(&id)
            || draft
                .as_ref()
                .is_some_and(|d| coordinator.recovery_pending(&d.entry_id))
            || (current.is_some() && draft.is_some())
        {
            return Ok(None);
        }
        Ok(Some(Owners { current, draft }))
    }
}
