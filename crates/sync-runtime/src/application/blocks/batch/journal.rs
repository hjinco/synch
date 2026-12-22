//! Share store round trips between independent note attempts. Callers keep
//! their path locks. While one transaction runs, collect the next group
//! instead of queuing individual transactions behind it in IndexedDB.
use super::*;

type Rows = Vec<Vec<store::Record>>;

pub(super) struct Journal<E> {
    reads: Collector<Vec<Lookup>, Rows, E>,
    writes: Collector<PushWrite, bool, E>,
}

impl<E> Default for Journal<E> {
    fn default() -> Self {
        Self {
            reads: Default::default(),
            writes: Default::default(),
        }
    }
}

// Store plans count lookups instead of ciphertext bytes. The normal
// case has an ID and two owner indexes, a rename can have both paths.
const LIMIT: Limit = Limit {
    items: 32,
    bytes: 96,
    max_active: 1,
    coalesce_at: 0,
};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Wasm file and crypto completions arrive in separate host callbacks.
    // Let peers join before opening an IndexedDB transaction. A single
    // save should never wait for another turn when it has no peers.
    async fn journal_turn(&self) -> Result<(), H::Error> {
        if self
            .host
            .stages()
            .is_some_and(|queue| queue.pipeline_usage().protected > 1)
        {
            self.host.batch_turn().await?;
        }
        Ok(())
    }

    fn journal(&self) -> Option<&Journal<H::Error>> {
        self.batches
            .as_ref()
            .filter(|_| self.pipeline.as_ref().is_some_and(|p| p.compact_note()))
            .map(|b| &b.journal)
    }

    pub(in crate::application::blocks) async fn read_owners(
        &self,
        lookups: Vec<Lookup>,
    ) -> Result<Rows, H::Error> {
        let length = lookups.len();
        let Some(journal) = self.journal().filter(|_| length <= LIMIT.bytes) else {
            return store::read_checked(self.tables, &lookups)
                .await
                .map_err(Into::into);
        };
        let _prepared = self.pipeline.as_ref().and_then(|p| p.batch_slot());
        journal
            .reads
            .run(
                lookups,
                length,
                LIMIT,
                H::invalid,
                self.journal_turn(),
                async |jobs| {
                    self.check_generation()?;
                    let lengths: Vec<_> = jobs.iter().map(Vec::len).collect();
                    let queries: Vec<_> = jobs.into_iter().flatten().collect();
                    let mut rows = store::read_checked(self.tables, &queries)
                        .await
                        .map_err(Into::into)?
                        .into_iter();
                    Ok(lengths
                        .into_iter()
                        .map(|n| Ok(rows.by_ref().take(n).collect()))
                        .collect())
                },
            )
            .await
    }

    pub(in crate::application::blocks) async fn write_journal(
        &self,
        write: PushWrite,
    ) -> Result<bool, H::Error> {
        let Some(journal) = self.journal() else {
            return store::run(self.tables, Op::CommitPush(vec![write]))
                .await
                .map_err(Into::into);
        };
        let _prepared = self.pipeline.as_ref().and_then(|p| p.batch_slot());
        journal
            .writes
            .run(
                write,
                1,
                LIMIT,
                H::invalid,
                self.journal_turn(),
                async |jobs| {
                    self.check_generation()?;
                    let count = jobs.len();
                    if count == 1 {
                        return Ok(vec![
                            store::run(self.tables, Op::CommitPush(jobs))
                                .await
                                .map_err(Into::into),
                        ]);
                    }
                    let Some(jobs) = store::Plan::try_commit_push(self.tables, jobs)
                        .await
                        .map_err(Into::into)?
                    else {
                        return Ok(vec![Ok(true); count]);
                    };
                    // A failed compare-and-swap commits nothing. Retry the same
                    // snapshots individually so one stale edit cannot reject its peers.
                    let mut results = Vec::with_capacity(count);
                    for job in jobs {
                        self.check_generation()?;
                        results.push(
                            store::run(self.tables, Op::CommitPush(vec![job]))
                                .await
                                .map_err(Into::into),
                        );
                    }
                    Ok(results)
                },
            )
            .await
    }
}
