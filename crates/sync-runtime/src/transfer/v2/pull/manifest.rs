use super::{
    Candidate, Destination, PullAction, PullInput,
    placement::{Owner, PathClaim},
    plan_pull,
};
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

    // Keep every decision paired with the exact local ownership observation
    // that produced it, including when the manifest skipped other entries.
    pub fn plan(
        &self,
        claims: Vec<PathClaim>,
        final_window: bool,
        trace: Option<&sync_trace::Scope>,
    ) -> Result<impl Iterator<Item = (PathClaim, PullAction)> + use<>, &'static str> {
        let mut entries = Vec::with_capacity(claims.len());
        for claim in &claims {
            let Some((item, Selection::Active { rollback })) = self.items.get(claim.index) else {
                return Err("Expected an inspected manifest target");
            };
            let (owner_id, moved) = match &claim.owner {
                Owner::Tracked { row, moved } => (Some(row.entry_id.clone()), *moved),
                Owner::Vacant | Owner::Draft(_) => (None, false),
            };
            entries.push(Candidate {
                entry_id: item.entry_id.clone(),
                updated_seq: item.updated_seq,
                owner_id,
                rollback: *rollback,
                deleted: item.deleted,
                moved,
                prefer_latest: item.managed_live,
            });
        }
        let actions = plan_pull(
            &PullInput {
                entries,
                final_window,
            },
            trace,
        );
        Ok(claims.into_iter().zip(actions))
    }
}

impl PullAction {
    // An earlier conflict copy can claim a destination after the initial plan.
    pub fn destination(&self, reserved: bool) -> Destination {
        match self.decision {
            Destination::Defer | Destination::Rollback | Destination::Delete => self.decision,
            _ if reserved => self.if_reserved,
            _ => self.decision,
        }
    }
}
