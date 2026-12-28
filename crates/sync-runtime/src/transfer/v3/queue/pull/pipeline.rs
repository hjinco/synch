//! Drive at most one metadata page ahead of the installer. Only a complete
//! page of independent, unmarked direct blocks can join a running window.
//! A dependent page or an error waits for its original place in the listing.
use super::*;
use crate::execution::selection::{PathFilter, checked_flags};
use futures_util::{Stream, stream};
use std::{cell::RefCell, future::poll_fn, task::Poll};

pub(super) struct ListedPage<E> {
    pub page: Page,
    pub prepared: Option<Vec<prepare::Prepared<E>>>,
    can_join: bool,
}

pub(super) type Ahead<E> = RefCell<Option<Result<ListedPage<E>, E>>>;

pub(super) struct WindowPlan<'a, E> {
    pub prefixes: Prefixes,
    paths: Installs,
    remaining: usize,
    next: Option<&'a Ahead<E>>,
}

impl<'a, E> WindowPlan<'a, E> {
    pub fn new(jobs: &[Install], paths: Installs, next: Option<&'a Ahead<E>>) -> Self {
        Self {
            prefixes: Prefixes::new(jobs.iter().map(|job| job.seq)),
            paths,
            remaining: MAX_REFILLS,
            next,
        }
    }

    // Only inspect a fully prepared page. Never wait on a later page
    // while the current jobs are holding resources or path locks.
    pub fn refill(&mut self, waiting: &mut VecDeque<Install>) -> Result<(), &'static str> {
        let Some(ahead) = self.next else {
            return Ok(());
        };
        let mut slot = ahead.borrow_mut();
        let Some(Ok(ready)) = slot.as_ref() else {
            return Ok(());
        };
        if self.remaining == 0
            || !ready.can_join
            || !ready
                .prepared
                .as_ref()
                .is_some_and(|plans| plans.iter().all(|p| p.independent(&mut self.paths)))
        {
            self.next = None;
            return Ok(());
        }
        let Some(Ok(ListedPage {
            page,
            prepared: Some(plans),
            ..
        })) = slot.take()
        else {
            return Err("Missing prepared page");
        };
        self.remaining -= 1;
        let start = self
            .prefixes
            .extend(page.entries.iter().map(|r| r.updated_seq));
        for (i, (entry, plan)) in page.entries.into_iter().zip(plans).enumerate() {
            waiting.push_back(plan.install(start + i, entry)?);
        }
        Ok(())
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    async fn can_join(
        &self,
        entries: &[Listed],
        prepared: &[prepare::Prepared<H::Error>],
    ) -> Result<bool, H::Error> {
        if prepared.len() != entries.len() {
            return Ok(false);
        }
        if self.store.deferred() {
            let ids: Vec<_> = entries.iter().map(|e| e.entry_id.to_string()).collect();
            // An incomplete lookup only disables joining. Process the page in order.
            let marked = checked_flags(&ids, self.store.marked(&ids).await?);
            if !marked.is_ok_and(|flags| !flags.contains(&true)) {
                return Ok(false);
            }
        }
        for plan in prepared {
            let Some(path) = plan.clean_path(self.blocks.version) else {
                return Ok(false);
            };
            if self.blocks.host.config_path(path)? != rules::ConfigPath::Ordinary
                || self.store.deferred() && self.excluded(path).await?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn listing(
        &self,
        request: Request,
        floor: u64,
    ) -> impl Stream<Item = Result<ListedPage<H::Error>, H::Error>> {
        stream::try_unfold(
            (Some(request), HashSet::new()),
            move |(request, mut seen)| async move {
                let Some(mut request) = request else {
                    return Ok(None);
                };
                let page = self.list(&request, floor).await?;
                if page.entries.iter().any(|item| !seen.insert(item.entry_id)) {
                    return Err(H::invalid("Repeated entry in v3 snapshot"));
                }
                // Keep the first page small and every targeted lookup at the
                // protocol's 100-ID limit.
                let direct = request.entry_ids.is_none()
                    && self.blocks.batches.is_some()
                    && page
                        .entries
                        .iter()
                        .all(|r| matches!(r.content_ref, Some(ContentRef::Block(_))));
                let mut prepared = None;
                let mut can_join = false;
                if direct
                    && page.entries.len() > PAGE
                    && page.entries.iter().all(|r| {
                        r.root_cipher_bytes
                            .is_some_and(|size| size <= pricing::BATCH_BYTES)
                    })
                {
                    let plans = self.prepare_page(&page.entries).await?;
                    can_join = self.can_join(&page.entries, &plans).await?;
                    prepared = Some(plans);
                }
                request.target_cursor = Some(page.target_cursor);
                request.after = page.next_after.clone();
                request.limit = if direct { self.pull_window() } else { PAGE };
                let next = page.has_more.then_some(request);
                Ok(Some((
                    ListedPage {
                        page,
                        prepared,
                        can_join,
                    },
                    (next, seen),
                )))
            },
        )
    }

    pub(super) async fn pages(
        &self,
        cursor: u64,
        ids: Option<Vec<String>>,
        run: &mut Pull,
    ) -> Result<Option<u64>, H::Error> {
        let unfiltered = ids.is_none();
        let mut deferred = None;
        let request = Request {
            since_cursor: if unfiltered { cursor } else { 0 },
            target_cursor: run.stream.target(),
            after: None,
            limit: PAGE,
            entry_ids: ids,
        };
        let mut listing = Box::pin(self.listing(request, cursor).fuse());
        let ahead = Ahead::default();
        let mut first = true;
        loop {
            let next = match ahead.take() {
                Some(next) => next?,
                None => match listing.next().await {
                    Some(next) => next?,
                    None => return Ok(deferred),
                },
            };
            let ListedPage { page, prepared, .. } = next;
            run.stream.listed(page.target_cursor);
            if unfiltered && first && !run.replay.missing.is_empty() {
                Box::pin(self.replay_older(cursor, &page, run)).await?;
            }
            first = false;
            let prefix = page.next_after.map(|a| a.updated_seq - 1);
            let prefetch = unfiltered && prefix.is_some();
            {
                let mut apply = Box::pin(self.apply_page_inner(
                    page.entries,
                    prepared,
                    prefetch.then_some(&ahead),
                    &mut deferred,
                    run,
                ));
                let mut fetching = false;
                poll_fn(|cx| {
                    if let Poll::Ready(result) = apply.as_mut().poll(cx) {
                        return Poll::Ready(result);
                    }
                    // A pending metadata authentication can own CPU permits
                    // needed by this page. Only gate starting a new lookup.
                    if prefetch
                        && ahead.borrow().is_none()
                        && (fetching || !self.schedule.is_some_and(|s| s.borrow().has_saves()))
                    {
                        fetching = true;
                        if let Poll::Ready(next) = listing.as_mut().poll_next(cx) {
                            fetching = false;
                            ahead.replace(next);
                            return apply.as_mut().poll(cx);
                        }
                    }
                    Poll::Pending
                })
                .await?;
            }
            if !run.stream.paused()
                && unfiltered
                && run.can_checkpoint(deferred)
                && let Some(prefix) = prefix
            {
                self.save_prefix(run, prefix).await?;
            }
            if run.stream.paused() {
                return Ok(None);
            }
        }
    }
}
