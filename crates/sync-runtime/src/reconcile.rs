mod baselines;
mod changes;
mod owners;
mod selection;
mod service;
#[cfg(test)]
mod tests;

use crate::local::{requires_base, server_backed};
use crate::rules::Exclusion;
use baselines::restore_baselines;
use changes::Changes;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use sync_vault_store::Stat;

pub(crate) use service::attempt;
pub use service::{Entry, FileSource, Listed, Options, Scan, ScanRules, Summary};

const BATCH: usize = 500;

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
