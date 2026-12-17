//! Interpret reconciliation inputs identically when planning reads and applying writes.
use super::{Draft, Mutation, Op, Row};
use crate::mutation::Update;
use serde::{Deserialize, Deserializer};

/// Distinguishes an absent field from an explicit `null`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Host update format. `deleteEntry` removes the entire entry. Otherwise a
/// supplied `dirty` mutation replaces the old one, `null` clears it, and an
/// omitted field keeps it unless `clearDirty` is set.
#[derive(Default, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(serde::Serialize))]
pub struct Reconcile {
    // Only an internal local edit can be known never to have been dispatched.
    #[serde(skip)]
    pub(in crate::store) queue_block: bool,
    pub entry_id: String,
    #[serde(default)]
    pub local: Option<Row>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub dirty: Option<Option<Mutation>>,
    #[serde(default)]
    pub clear_dirty: bool,
    #[serde(default)]
    pub delete_entry: bool,
    #[serde(default)]
    pub require_base_blob: bool,
}

/// Scans, watcher events, uploads and recovery share this mapping.
impl From<&Update> for Reconcile {
    fn from(update: &Update) -> Self {
        Self {
            queue_block: update.delete_entry
                && update.local.as_ref().is_some_and(|l| l.v3.is_some())
                || update
                    .dirty
                    .as_ref()
                    .is_some_and(|d| d.pending.v3.is_some()),
            entry_id: update.entry_id.clone(),
            local: update.local.clone(),
            dirty: update.dirty.as_ref().map(|d| Some(Mutation::from(d))),
            clear_dirty: update.clear_dirty,
            delete_entry: update.delete_entry,
            require_base_blob: update.require_base_blob.unwrap_or_default(),
        }
    }
}

impl Op {
    pub(crate) fn reconcile<'a>(updates: impl IntoIterator<Item = &'a Update>) -> Self {
        Self::Reconcile(updates.into_iter().map(Reconcile::from).collect())
    }

    pub(crate) fn replace_pending(id: &str, local: Option<Row>, mutation: Mutation) -> Self {
        Self::Reconcile(vec![Reconcile {
            entry_id: id.into(),
            local,
            dirty: Some(Some(mutation)),
            ..Default::default()
        }])
    }
}

enum Change<'a> {
    Delete,
    Update {
        local: Option<&'a Row>,
        pending: PendingChange<'a>,
    },
}

enum PendingChange<'a> {
    Keep,
    Clear,
    Set {
        mutation: &'a Mutation,
        require_base: bool,
    },
}

impl Reconcile {
    // An entry deletion overrides the whole edit. A fresh mutation overrides
    // the clear flag inherited from a restored scan baseline.
    fn change(&self) -> Change<'_> {
        if self.delete_entry {
            return Change::Delete;
        }
        let pending = match &self.dirty {
            Some(Some(mutation)) => PendingChange::Set {
                mutation,
                require_base: self.require_base_blob,
            },
            Some(None) => PendingChange::Clear,
            None if self.clear_dirty => PendingChange::Clear,
            None => PendingChange::Keep,
        };
        Change::Update {
            local: self.local.as_ref(),
            pending,
        }
    }

    pub(super) fn required_base(&self) -> Option<&Mutation> {
        match self.change() {
            Change::Update {
                pending:
                    PendingChange::Set {
                        mutation,
                        require_base: true,
                    },
                ..
            } => Some(mutation),
            _ => None,
        }
    }

    pub(super) fn apply(&self, draft: &mut Draft) {
        match self.change() {
            Change::Delete => draft.set(&self.entry_id, None),
            Change::Update { local, pending } => draft.update(&self.entry_id, |record| {
                match pending {
                    PendingChange::Keep => {}
                    PendingChange::Clear => record.clear_pending(),
                    PendingChange::Set { mutation, .. } => {
                        record.set_pending(mutation);
                        if self.queue_block {
                            record.extra.insert(
                                super::Record::QUEUED_BLOCK.into(),
                                mutation.mutation_id.clone().into(),
                            );
                        }
                    }
                }
                if let Some(local) = local {
                    record.set_local(local);
                }
            }),
        }
    }
}
