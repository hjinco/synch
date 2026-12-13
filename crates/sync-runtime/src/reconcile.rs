mod baselines;
mod changes;
mod owners;
mod selection;
mod service;
#[cfg(test)]
mod tests;

use crate::local::{Stat, requires_base, server_backed};
use crate::rules::Exclusion;
use baselines::restore_baselines;
use changes::Changes;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

pub(crate) use service::attempt;
pub use service::{Entry, FileSource, Listed, Options, Scan, ScanRules, Summary};

const BATCH: usize = 500;
