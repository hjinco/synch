//! Prepare only metadata. Neither the listing nor a cached store observation
//! authorizes a file write. The installer checks ownership under its locks.
use super::*;

pub(super) struct Prepared<E> {
    target: Result<Option<Target>, E>,
    watch: Watch,
    record: Option<store::Record>,
}

pub(super) struct Live {
    pub target: Target,
    pub record: Option<store::Record>,
    pub watch: Option<Watch>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    // A live v3 page can share one bounded store read. Other pages keep
    // the ordered handling of tombstones, legacy roots and recovery.
    pub(super) async fn prepare_page(
        &self,
        entries: &[Listed],
    ) -> Result<Vec<Prepared<H::Error>>, H::Error> {
        if entries.len() < 2
            || entries.iter().any(|item| {
                !matches!(
                    item.content_ref,
                    Some(ContentRef::Block(_) | ContentRef::Manifest(_))
                ) || self
                    .blocks
                    .coordinator
                    .recovery_pending(&item.entry_id.to_string())
            })
        {
            return Ok(Vec::new());
        }
        let watch = self.blocks.coordinator.watch();
        let lookups: Vec<_> = entries
            .iter()
            .map(|item| Lookup::Id(item.entry_id.to_string()))
            .collect();
        let rows = store::read_checked(self.blocks.tables, &lookups);

        // WebCrypto can authenticate independent metadata while IndexedDB
        // reads. Drain CPU work before any install can need the same permits.
        // Consume successes and errors strictly in listing order.
        let width = self
            .blocks
            .host
            .budget()
            .scheduling_targets()
            .map_or(1, |t| t.cpu_jobs as usize);
        let targets = futures_util::stream::iter(entries)
            .map(|item| async move {
                self.check()?;
                let remote = item
                    .clone()
                    .live()
                    .ok_or_else(|| H::invalid("Missing live root"))?;
                self.blocks.try_authenticate(&remote).await
            })
            .buffered(width.clamp(1, entries.len()))
            .collect::<Vec<_>>();
        let (rows, targets) = futures_util::future::join(rows, targets).await;
        rows.map_err(Into::into)?
            .into_iter()
            .zip(targets)
            .zip(lookups)
            .map(|((mut records, target), lookup)| {
                let record = records.pop();
                if !records.is_empty()
                    || record.as_ref().is_some_and(
                        |row| !matches!(&lookup, Lookup::Id(id) if row.entry_id == *id),
                    )
                {
                    return Err(H::invalid("Mismatched entry in page lookup"));
                }
                Ok(Prepared {
                    target,
                    watch: watch.clone(),
                    record,
                })
            })
            .collect()
    }

    pub(super) async fn live_file(
        &self,
        remote: &Remote,
        prepared: Option<Prepared<H::Error>>,
    ) -> Result<Option<Live>, H::Error> {
        let target = if let Some(plan) = prepared {
            let Some(target) = plan.target? else {
                return Ok(None);
            };
            // A concurrent edit or earlier move only invalidates related keys.
            if plan.watch.current(&target.resources()) {
                return Ok(Some(Live {
                    target,
                    watch: Some(plan.watch),
                    record: plan.record,
                }));
            }
            target
        } else {
            let Some(target) = self.blocks.try_authenticate(remote).await? else {
                return Ok(None);
            };
            target
        };
        let record = store::by_id(self.blocks.tables, remote.entry_id.to_string())
            .await
            .map_err(Into::into)?;
        Ok(Some(Live {
            target,
            record,
            watch: None,
        }))
    }
}

impl<E> Prepared<E> {
    pub(super) fn clean_path(&self, version: KeyVersion) -> Option<&str> {
        let target = self.target.as_ref().ok()?.as_ref()?;
        if let Some(row) = &self.record
            && (row.dirty
                || row.has_pending_install()
                || !target.clean_update(&row.state(), version))
        {
            return None;
        }
        Some(&target.path)
    }

    pub(super) fn independent(&self, paths: &mut Installs) -> bool {
        matches!(&self.target, Ok(Some(target))
            if self.watch.current(&target.resources()) && paths.reserve(target.revision.entry_id, rules::path_alias_key(&target.path), None))
    }

    pub(super) fn install(self, index: usize, entry: Listed) -> Result<Install, &'static str> {
        Ok(Install {
            index,
            seq: entry.updated_seq,
            remote: entry.live().ok_or("Missing live root")?,
            target: self
                .target
                .ok()
                .flatten()
                .ok_or("Missing authenticated revision")?,
            observed: Some(changes::Observation {
                watch: self.watch,
                state: self.record.map(|row| Box::new(row.state())),
            }),
        })
    }
}
