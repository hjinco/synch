use super::{Candidate, Destination, PullAction, PullInput, plan_pull};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub(super) path: String,
    pub(super) entry_id: String,
    pub(super) updated_seq: u64,
    pub(super) revision: u64,
    pub(super) deleted: bool,
    pub(super) excluded: bool,
    pub(super) managed_live: bool,
    pub(super) applied: bool,
    pub(super) context_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub(super) index: usize,
    pub(super) owner_id: Option<String>,
    pub(super) moved: bool,
}

enum Selection {
    Excluded,
    Ignore,
    Supersede,
    Inspect,
    Active { rollback: bool },
}

#[derive(Debug, PartialEq)]
pub enum Inspection {
    Ignore,
    Rollback,
    Skip,
    Supersede,
    CheckMerge,
    Inspect,
    NoTarget,
}

pub struct Manifest {
    items: Vec<(Item, Selection)>,
    plans: Vec<PullAction>,
}

impl Manifest {
    pub fn new(items: Vec<Item>) -> Self {
        // Applied and recovery-only entries still compete for managed paths.
        let mut latest: HashMap<&str, &Item> = HashMap::new();
        for item in items
            .iter()
            .filter(|i| !i.excluded && !i.deleted && i.managed_live)
        {
            let owner = latest.entry(&item.path).or_insert(item);
            // Preserve JavaScript's UTF-16 tie order.
            if item.updated_seq > owner.updated_seq
                || (item.updated_seq == owner.updated_seq
                    && item
                        .entry_id
                        .encode_utf16()
                        .cmp(owner.entry_id.encode_utf16())
                        .is_gt())
            {
                *owner = item;
            }
        }
        let selections: Vec<_> = items
            .iter()
            .map(|item| {
                if item.excluded {
                    Selection::Excluded
                } else if item.applied {
                    Selection::Ignore
                } else if latest
                    .get(item.path.as_str())
                    .is_some_and(|owner| owner.entry_id != item.entry_id)
                {
                    Selection::Supersede
                } else if item.context_only {
                    Selection::Ignore
                } else {
                    Selection::Inspect
                }
            })
            .collect();
        Self {
            items: items.into_iter().zip(selections).collect(),
            plans: Vec::new(),
        }
    }

    pub fn lookups(&self) -> Vec<usize> {
        let mut excluded = Vec::new();
        let mut accepted = Vec::new();
        for (i, (_, selection)) in self.items.iter().enumerate() {
            match selection {
                Selection::Excluded => excluded.push(i),
                Selection::Ignore => (),
                _ => accepted.push(i),
            }
        }
        excluded.extend(accepted);
        excluded
    }

    pub fn inspect(
        &mut self,
        index: usize,
        local_revision: Option<u64>,
    ) -> Result<Inspection, &'static str> {
        let (item, selection) = self.items.get_mut(index).ok_or("Invalid manifest index")?;
        let rollback = local_revision.is_some_and(|revision| revision > item.revision);
        Ok(match selection {
            Selection::Ignore => Inspection::Ignore,
            Selection::Excluded | Selection::Supersede if rollback => Inspection::Rollback,
            Selection::Excluded if item.applied => Inspection::Ignore,
            Selection::Excluded => Inspection::Skip,
            Selection::Supersede => Inspection::Supersede,
            Selection::Inspect => {
                // An older authenticated revision still participates in the deferred suffix.
                // Report the rollback only when this window actually processes that entry.
                *selection = Selection::Active { rollback };
                if rollback {
                    Inspection::NoTarget
                } else if local_revision == Some(item.revision) {
                    Inspection::CheckMerge
                } else {
                    Inspection::Inspect
                }
            }
            Selection::Active { .. } => return Err("Manifest entry already inspected"),
        })
    }

    pub fn plan(&mut self, targets: Vec<Target>, final_window: bool) -> Result<(), &'static str> {
        let mut entries = Vec::with_capacity(targets.len());
        for target in targets {
            let Some((item, Selection::Active { rollback })) = self.items.get(target.index) else {
                return Err("Expected an inspected manifest target");
            };
            entries.push(Candidate {
                entry_id: item.entry_id.clone(),
                updated_seq: item.updated_seq,
                owner_id: target
                    .owner_id
                    .filter(|id| !rollback && !item.deleted && id != &item.entry_id),
                rollback: *rollback,
                deleted: item.deleted,
                moved: target.moved,
                prefer_latest: item.managed_live,
            });
        }
        self.plans = plan_pull(&PullInput {
            entries,
            final_window,
        });
        Ok(())
    }

    // An earlier conflict copy can claim a destination after the initial plan.
    pub fn destination(
        &self,
        position: usize,
        reserved: bool,
    ) -> Result<Destination, &'static str> {
        let action = self.plans.get(position).ok_or("Invalid pull target")?;
        Ok(match action.decision {
            Destination::Defer | Destination::Rollback | Destination::Delete => action.decision,
            _ if reserved => action.if_reserved,
            _ => action.decision,
        })
    }
}
