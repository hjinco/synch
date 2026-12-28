mod baselines;
mod changes;
mod observation;
mod owners;
mod selection;
mod service;
#[cfg(test)]
mod tests;
mod transfers;

use crate::local::{requires_base, server_backed};
use baselines::restore_baselines;
use changes::Changes;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use sync_rules::Exclusion;
use sync_vault_store::Stat;

pub(crate) use service::attempt;
pub use service::{Entry, FileSource, Listed, Options, Scan, ScanRules, Summary};

const BATCH: usize = 500;

pub(crate) async fn run<S: Scan>(
    state: &crate::execution::coordinator::Coordinator,
    rules: &impl ScanRules<S::Error>,
    options: Options,
    open: impl AsyncFn() -> Result<S, S::Error>,
    check: impl Fn() -> Result<(), S::Error>,
    changed: impl Fn(&S::Error) -> bool,
) -> Result<Summary, S::Error> {
    // Only rebuild snapshots before the first write. A failed commit may
    // already have persisted part of the batch.
    let writing = std::cell::Cell::new(false);
    crate::execution::coordinator::retry(
        async || {
            check()?;
            let watch = state.watch();
            let io = open().await?;
            check()?;
            let result = attempt(&io, rules, options, watch, &check, || writing.set(true)).await?;
            check()?;
            if !result.deferred_reads {
                io.remember_listing();
            }
            Ok(result)
        },
        |error| !writing.get() && changed(error),
    )
    .await
}

/// A host may share a validated, unchanged snapshot with its next scan.
/// Selection and transfer recovery only need private rows when they edit it.
pub type Entries = Rc<Vec<Entry>>;

fn keep(entries: &mut Entries, index: usize, kept: &mut usize) {
    if *kept != index {
        Rc::make_mut(entries).swap(*kept, index);
    }
    *kept += 1;
}

fn trim(entries: &mut Entries, kept: usize) {
    if kept != entries.len() {
        Rc::make_mut(entries).truncate(kept);
    }
}
