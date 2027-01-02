use super::{owners::Files, *};
use crate::{execution::mutation::Writer, local::Paths};
use sync_content::Operation;

/// Reuse storage lookups only within this scan attempt. Device rules are live.
pub(super) struct Exclusions {
    cache: HashMap<String, bool>,
    pub trace: sync_trace::Scope,
}

impl Exclusions {
    pub fn new(trace: &sync_trace::Scope) -> Self {
        Self {
            cache: HashMap::new(),
            trace: trace.clone(),
        }
    }

    pub async fn excluded<E>(&mut self, rules: &impl ScanRules<E>, path: &str) -> Result<bool, E> {
        if rules.device(path)? {
            return Ok(true);
        }
        if let Some(&known) = self.cache.get(path) {
            return Ok(known);
        }
        let excluded = match rules.excluded_alias(path).await? {
            Exclusion::Rule(value) => return Ok(value),
            Exclusion::Storage(value) => value,
        };
        self.cache.insert(path.into(), excluded);
        Ok(excluded)
    }
}

pub(super) async fn select<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    files: &Files,
    mut entries: Entries,
    changes: &mut Changes,
    exclusions: &mut Exclusions,
) -> Result<Entries, S::Error> {
    // Compact in place. Both passes preserve input order and can await live
    // rules, so keep the read and write positions separate across each await.
    let mut kept = 0;
    let mut excluded = HashSet::new();
    'entry: for i in 0..entries.len() {
        if i % BATCH == 0 {
            io.yield_if_needed().await?;
        }
        let e = &entries[i];
        // Emit the scan view at the same yielding boundary as selection.
        // Transfer protection can hide a journal or an entire entry first.
        if exclusions.trace.enabled() {
            e.baseline(&exclusions.trace, false);
        }
        let local = e.local.as_ref().and_then(|r| r.path.as_deref());
        if e.local.as_ref().is_some_and(|r| r.deleted) && e.dirty.is_none() {
            changes.cancel_delete(e)
        }
        let deletion = e.dirty.as_ref().is_some_and(|p| p.op == Operation::Delete);
        let mutation = match &e.dirty {
            Some(p) if deletion || options.exclusions || local.is_none_or(str::is_empty) => {
                Some(io.local().decrypt(p).await?)
            }
            _ => None,
        };
        if options.exclusions {
            let mut seen = HashSet::new();
            for path in [
                local,
                e.remote.as_ref().and_then(|r| r.path.as_deref()),
                mutation.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if !path.is_empty() && seen.insert(path) && io.hidden(path).await? {
                    changes.forget_local(e);
                    continue 'entry;
                }
            }
        }
        let delete = if deletion { mutation.as_deref() } else { None };
        if e.dirty.is_some()
            && let Some(path) = delete
                .or(local)
                .or(mutation.as_deref())
                .filter(|s| !s.is_empty())
            && !files.contains(path)
            && exclusions.excluded(rules, path).await?
        {
            excluded.insert(e.entry_id.clone());
        } else if let Some(path) = delete.filter(|s| !s.is_empty())
            && !rules.included(path)?
        {
            changes.clear_pending(e);
            changes.cancel_delete(e);
            continue;
        }
        if delete.is_some() || e.delete_path.is_some() {
            let path = delete.filter(|s| !s.is_empty()).map(str::to_owned);
            Rc::make_mut(&mut entries)[i].delete_path = path;
        }
        keep(&mut entries, i, &mut kept);
    }
    trim(&mut entries, kept);
    if !excluded.is_empty() {
        for restore in restore_baselines(&entries, &excluded) {
            let e = &mut Rc::make_mut(&mut entries)[restore.index];
            let local = if restore.delete_entry {
                None
            } else {
                let mut row = e
                    .remote
                    .clone()
                    .ok_or_else(|| S::Local::invalid("Missing remote scan baseline"))?;
                row.revision = None;
                row.local_mtime = None;
                row.local_size = None;
                Some(row)
            };
            changes.restore(e, local);
        }
    }
    kept = 0;
    for i in 0..entries.len() {
        if i % BATCH == 0 {
            io.yield_if_needed().await?;
        }
        let e = &entries[i];
        if changes.removes_entry(&e.entry_id) {
            continue;
        }
        if let Some(local) = &e.local
            && let Some(path) = local.live_path()
            && (!rules.included(path)?
                || (!files.contains(path) && exclusions.excluded(rules, path).await?))
        {
            // protect_transfers hides queued V3 edits from this scan. An
            // unpublished draft still owns its path until it is re-included.
            if local.v3.is_none() && (e.dirty.is_some() || !server_backed(e.remote.as_ref())) {
                changes.clear_pending(e)
            }
        } else {
            keep(&mut entries, i, &mut kept);
        }
    }
    trim(&mut entries, kept);
    Ok(entries)
}
