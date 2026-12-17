use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(in crate::application::blocks) async fn pull(
        &self,
        ids: Option<Vec<String>>,
    ) -> Result<(), H::Error> {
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
        }
        progress.total_known = true;
        (self.report)(progress)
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
            for item in page.entries {
                self.check()?;
                // Keep the first unsupported sequence in the next incremental
                // listing, even when subsequent pages install successfully.
                let seq = item.updated_seq;
                let applied = match self.apply(item).await {
                    Err(e) if self.blocks.host.deferred_snapshot(&e) => false,
                    result => result?,
                };
                if !applied {
                    deferred.get_or_insert(seq);
                    continue;
                }
                progress.total_entries += 1;
                progress.completed_entries += 1;
                (self.report)(*progress)?;
            }
            if !page.has_more {
                return Ok(deferred);
            }
            request.target_cursor = *target;
            request.after = page.next_after;
        }
    }
}
