use super::{owners::Files, service::Changes, *};
use crate::{
    Operation,
    local::Paths,
    mutation::{Update, Writer},
};

/// Reuse storage lookups only within this scan attempt. Device rules are live.
#[derive(Default)]
pub(super) struct Exclusions(HashMap<String, bool>);

impl Exclusions {
    pub async fn excluded<E>(&mut self, rules: &impl ScanRules<E>, path: &str) -> Result<bool, E> {
        if rules.device(path)? {
            return Ok(true);
        }
        if let Some(&known) = self.0.get(path) {
            return Ok(known);
        }
        let excluded = match rules.excluded_alias(path).await? {
            Exclusion::Rule(value) => return Ok(value),
            Exclusion::Storage(value) => value,
        };
        self.0.insert(path.into(), excluded);
        Ok(excluded)
    }
}

fn cancel(changes: &mut Changes, e: &Entry) {
    if let Some(path) = e
        .remote
        .as_ref()
        .filter(|r| !r.deleted)
        .and_then(|r| r.path.as_ref())
        .filter(|p| !p.is_empty())
    {
        changes.canceled.push((e.entry_id.clone(), path.clone()));
    }
}
pub(super) async fn select<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    files: &Files,
    mut entries: Vec<Entry>,
    changes: &mut Changes,
    exclusions: &mut Exclusions,
) -> Result<Vec<Entry>, S::Error> {
    // Compact in place. Both passes preserve input order and can await live
    // rules, so keep the read and write positions separate across each await.
    let mut kept = 0;
    let mut excluded = HashSet::new();
    'entry: for i in 0..entries.len() {
        if i % service::BATCH == 0 {
            io.yield_if_needed().await?;
        }
        let e = &mut entries[i];
        let local = e.local.as_ref().and_then(|r| r.path.as_deref());
        if e.local.as_ref().is_some_and(|r| r.deleted) && e.dirty.is_none() {
            cancel(changes, e)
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
                    changes.clear(e, true);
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
            changes.clear(e, false);
            cancel(changes, e);
            continue;
        }
        e.delete_path = delete.filter(|s| !s.is_empty()).map(str::to_owned);
        entries.swap(i, kept);
        kept += 1;
    }
    entries.truncate(kept);
    if !excluded.is_empty() {
        for restore in restore_baselines(&entries, &excluded) {
            let e = &mut entries[restore.index];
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
            changes.remember_paths(e);
            e.local = local.clone();
            e.dirty = None;
            e.delete_path = None;
            changes
                .positions
                .insert(e.entry_id.clone(), changes.baselines.len());
            changes.baselines.push(Update {
                entry_id: e.entry_id.clone(),
                local,
                delete_entry: restore.delete_entry,
                clear_dirty: !restore.delete_entry,
                ..Default::default()
            });
        }
    }
    kept = 0;
    for i in 0..entries.len() {
        if i % service::BATCH == 0 {
            io.yield_if_needed().await?;
        }
        let e = &entries[i];
        if changes
            .positions
            .get(&e.entry_id)
            .is_some_and(|&i| changes.baselines[i].delete_entry)
        {
            continue;
        }
        if let Some(path) = e
            .local
            .as_ref()
            .filter(|r| !r.deleted)
            .and_then(|r| r.path.as_deref())
            .filter(|s| !s.is_empty())
            && (!rules.included(path)?
                || (!files.contains(path) && exclusions.excluded(rules, path).await?))
        {
            if e.dirty.is_some() || e.remote.as_ref().and_then(|r| r.revision).unwrap_or(0) == 0 {
                changes.clear(e, false)
            }
        } else {
            entries.swap(i, kept);
            kept += 1;
        }
    }
    entries.truncate(kept);
    Ok(entries)
}
