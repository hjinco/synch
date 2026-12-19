use super::*;
use futures_util::{StreamExt, stream};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(in crate::application::blocks) async fn pull(
        &self,
        ids: Option<Vec<String>>,
    ) -> Result<(), H::Error> {
        self.blocks.guarded(self.pull_inner(ids)).await
    }

    async fn pull_inner(&self, ids: Option<Vec<String>>) -> Result<(), H::Error> {
        self.check()?;
        let cursor = self.store.cursor().await?;
        let mut target = None;
        let mut progress = Progress {
            total_known: false,
            total_entries: 0,
            completed_entries: 0,
        };
        (self.report)(progress)?;
        if let Some(ids) = ids {
            // A targeted read cannot say anything about intervening entries.
            for batch in ids.chunks(PAGE) {
                self.pages(cursor, Some(batch.to_vec()), &mut target, &mut progress)
                    .await?;
            }
        } else {
            let deferred = self.pages(cursor, None, &mut target, &mut progress).await?;
            self.checkpoint(
                cursor,
                crate::checkpoint::pull(cursor, None, deferred, target),
            )
            .await?;
            // A one-shot caller has no scheduled retry. Preserve the gap and
            // report an incomplete replica instead of claiming success.
            if self.read_only && deferred.is_some() {
                return Err(H::invalid(
                    "Pull incomplete. Some files could not be applied.",
                ));
            }
        }
        progress.total_known = true;
        (self.report)(progress)
    }

    fn applied(
        &self,
        seq: u64,
        result: Result<bool, H::Error>,
        deferred: &mut Option<u64>,
        progress: &mut Progress,
    ) -> Result<(), H::Error> {
        self.check()?;
        let applied = match result {
            Err(e) if self.blocks.host.deferred_snapshot(&e) || H::staging_full(&e) => false,
            result => result?,
        };
        if !applied {
            // Completions can arrive out of order. Keep the earliest gap.
            *deferred = Some(deferred.map_or(seq, |first| first.min(seq)));
            return Ok(());
        }
        progress.total_entries += 1;
        progress.completed_entries += 1;
        (self.report)(*progress)
    }

    async fn install_batch(
        &self,
        batch: &mut Vec<(u64, Remote, Target)>,
        deferred: &mut Option<u64>,
        progress: &mut Progress,
    ) -> Result<(), H::Error> {
        let mut active = stream::iter(batch.drain(..))
            .map(
                |(seq, remote, target)| async move { (seq, self.apply_file(remote, target).await) },
            )
            .buffer_unordered(self.width());
        while let Some((seq, result)) = active.next().await {
            self.applied(seq, result, deferred, progress)?;
        }
        Ok(())
    }

    async fn pages(
        &self,
        cursor: u64,
        ids: Option<Vec<String>>,
        target: &mut Option<u64>,
        progress: &mut Progress,
    ) -> Result<Option<u64>, H::Error> {
        let mut deferred = None;
        let mut request = Request {
            since_cursor: if ids.is_some() { 0 } else { cursor },
            target_cursor: *target,
            after: None,
            limit: PAGE,
            entry_ids: ids,
        };
        let mut seen = HashSet::new();
        loop {
            let page = self.list(&request, cursor).await?;
            if page.entries.iter().any(|item| !seen.insert(item.entry_id)) {
                return Err(H::invalid("Repeated entry in v3 snapshot"));
            }
            *target = Some(page.target_cursor);
            let mut batch = Vec::new();
            let mut paths = Paths::default();
            for item in page.entries {
                self.check()?;
                let seq = item.updated_seq;
                // Resolve path changes in listing order. Only independent
                // content installs can pass an unfinished download.
                if item.deleted {
                    self.install_batch(&mut batch, &mut deferred, progress)
                        .await?;
                    paths = Paths::default();
                    let result = self.apply_tombstone(item).await;
                    self.applied(seq, result, &mut deferred, progress)?;
                    continue;
                }
                // Legacy roots can predate the size catalog. Retry the listing
                // without issuing an unpriced GET or skipping this sequence.
                if item.root_cipher_bytes.is_none()
                    && let Some(ContentRef::WholeV2(root)) = item.content_ref
                {
                    self.blocks
                        .whole_metadata(
                            item.entry_id,
                            item.revision,
                            root,
                            &item.encrypted_metadata,
                        )
                        .await?;
                    self.applied(seq, Ok(false), &mut deferred, progress)?;
                    continue;
                }
                let remote = item.live().ok_or_else(|| H::invalid("Missing live root"))?;
                let Some(target) = self.blocks.try_authenticate(&remote).await? else {
                    self.applied(seq, Ok(false), &mut deferred, progress)?;
                    continue;
                };
                let independent = self.width() > 1
                    && store::by_id(self.blocks.tables, remote.entry_id.to_string())
                        .await
                        .map_err(Into::into)?
                        .is_none_or(|record| {
                            let state = record.state();
                            state.dirty.is_none()
                                && state.base.path.as_deref() == Some(target.path.as_str())
                        });
                if !independent || !paths.add(&target.path) {
                    self.install_batch(&mut batch, &mut deferred, progress)
                        .await?;
                    paths = Paths::default();
                    paths.add(&target.path);
                }
                batch.push((seq, remote, target));
                if !independent || batch.len() == self.width() {
                    self.install_batch(&mut batch, &mut deferred, progress)
                        .await?;
                    paths = Paths::default();
                }
            }
            self.install_batch(&mut batch, &mut deferred, progress)
                .await?;
            if !page.has_more {
                return Ok(deferred);
            }
            request.target_cursor = *target;
            request.after = page.next_after;
        }
    }
}
