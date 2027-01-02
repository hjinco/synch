//! Internal reads have a fixed result type. Only the Wasm query protocol needs JSON.
use super::{EntryRow, Lookup, PendingRow, Record, RemoteRow, StateRow, Tables, read_checked};
use crate::Row;

// Execution needs Tables, which also permits writes. Only the store can define
// operations accepted by the hosts' read-only query ports.
mod private {
    pub trait Sealed {}
    impl<T> Sealed for super::ById<T> {}
    impl Sealed for super::States<'_> {}
    impl Sealed for super::EntryAt {}
    impl Sealed for super::LocalStateAt<'_> {}
    impl Sealed for super::OwnersAt<'_> {}
    impl Sealed for super::Pending {}
    impl Sealed for super::PendingOwners<'_> {}
    impl Sealed for super::Remotes {}
    impl Sealed for super::ReconcileStates {}
    impl Sealed for super::ObservedMoves {}
}

/// A store-defined query and its result.
/// Only this crate can define new queries.
#[allow(async_fn_in_trait)]
pub trait Read: private::Sealed {
    type Output;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error>;
}

/// Entries that no longer describe the same upload are only eligible
/// for conditional cleanup. They must not influence path ownership.
#[derive(Default)]
pub struct MoveHistory {
    pub active: Vec<crate::ObservedMove>,
    pub stale: Vec<String>,
}

pub struct ObservedMoves(pub sync_content::v3::Id);
impl Read for ObservedMoves {
    type Output = MoveHistory;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        crate::ops::moves::load(store, self.0).await
    }
}

pub struct ById<T> {
    id: String,
    project: fn(&Record) -> Option<T>,
}

impl<T> Read for ById<T> {
    type Output = Option<T>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        Ok(super::by_id(store, self.id)
            .await?
            .as_ref()
            .and_then(self.project))
    }
}

pub fn entry(id: String) -> ById<EntryRow> {
    ById {
        id,
        project: Record::entry,
    }
}
pub fn remote(id: String) -> ById<RemoteRow> {
    ById {
        id,
        project: Record::remote,
    }
}
pub fn local(id: String) -> ById<Row> {
    ById {
        id,
        project: Record::local,
    }
}
pub fn dirty(id: String) -> ById<PendingRow> {
    ById {
        id,
        project: Record::pending,
    }
}
pub fn state(id: String) -> ById<StateRow> {
    ById {
        id,
        project: |r| Some(r.state()),
    }
}

/// One result per requested ID, including missing entries and duplicates.
pub struct States<'a>(pub &'a [&'a str]);
impl Read for States<'_> {
    type Output = Vec<Option<StateRow>>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let states = super::states(store, self.0).await?;
        for (id, state) in self.0.iter().zip(&states) {
            if state.as_ref().is_some_and(|s| s.entry_id != *id) {
                return Err(super::Invalid("Unexpected transfer state ID".into()).into());
            }
        }
        Ok(states)
    }
}

pub struct EntryAt(pub String);
impl Read for EntryAt {
    type Output = Option<EntryRow>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let rows = read_checked(store, &super::query::entry_lookups(&self.0)).await?;
        Ok(super::query::entry_at(&self.0, &mut rows.into_iter()))
    }
}

/// Keep the local file, its base and the pending mutation from the same lookup.
/// A remote path alone must not claim a local save.
pub struct LocalStateAt<'a>(pub &'a str);
impl Read for LocalStateAt<'_> {
    type Output = Option<StateRow>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let rows = read_checked(store, &[Lookup::LocalPath(self.0.into())]).await?;
        Ok(rows[0].first().filter(|r| r.local_known).map(Record::state))
    }
}

/// A remote name can be hidden from EntryAt by a pending local move or
/// deletion. Read both claims from the same snapshot before creating an ID.
pub struct OwnersAt<'a>(pub &'a str);

pub struct PathOwners {
    pub visible: Option<String>,
    pub remote: Option<RemoteRow>,
}

impl PathOwners {
    pub fn claimed_by_other(&self, entry_id: &str) -> bool {
        self.visible.as_deref().is_some_and(|id| id != entry_id)
            || self.remote.as_ref().is_some_and(|r| r.entry_id != entry_id)
    }
}

impl Read for OwnersAt<'_> {
    type Output = PathOwners;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let rows = read_checked(store, &super::query::entry_lookups(self.0)).await?;
        let remote = rows[1].first().and_then(Record::remote);
        let visible = super::query::entry_at(self.0, &mut rows.into_iter()).map(|r| r.entry_id);
        Ok(PathOwners { visible, remote })
    }
}

pub struct Pending(Vec<Lookup>);
pub fn pending() -> Pending {
    Pending(vec![Lookup::pending(None, vec![])])
}
pub fn all_blocked() -> Pending {
    Pending(super::blocked_lookups().collect())
}
impl Read for Pending {
    type Output = Vec<PendingRow>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let rows = read_checked(store, &self.0).await?;
        Ok(rows.iter().flatten().filter_map(Record::pending).collect())
    }
}

/// A path can be absent from both unique indexes while a deletion or a
/// conflict copy is pending. Keep its claims from the same queue snapshot.
pub struct PendingOwners<'a> {
    pub path: &'a str,
    pub old_path: Option<&'a str>,
    pub hash: Option<&'a str>,
}

pub struct PendingOwner {
    pub edit: PendingRow,
    pub base_path: Option<String>,
    pub displacement_path: Option<String>,
}

impl Read for PendingOwners<'_> {
    type Output = Vec<PendingOwner>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        let lookup = Lookup::Pending {
            limit: None,
            exclude: vec![],
            event: Some(super::PendingEvent {
                path: self.path.to_owned(),
                old_path: self.old_path.map(str::to_owned),
                hash: self.hash.map(str::to_owned),
            }),
        };
        let rows = read_checked(store, &[lookup]).await?;
        Ok(rows
            .into_iter()
            .flatten()
            .filter_map(|row| {
                // Avoid copying unrelated v3 delete journals. A legacy
                // deletion can name a different encrypted path.
                if row.pending_op == Some(sync_content::Operation::Delete)
                    && row.pending_v3.is_some()
                    && !row.extra.contains_key(Record::DISPLACEMENT)
                    && !row
                        .base_path
                        .as_deref()
                        .is_some_and(|p| p == self.path || Some(p) == self.old_path)
                {
                    return None;
                }
                let edit = row.pending()?;
                let displacement_path = if edit.displacing() {
                    row.state().pending_displacement_path()
                } else {
                    None
                };
                Some(PendingOwner {
                    edit,
                    base_path: row.base_path,
                    displacement_path,
                })
            })
            .collect())
    }
}

pub struct Remotes;
impl Read for Remotes {
    type Output = Vec<Row>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        super::remote_rows(store).await
    }
}

pub struct ReconcileStates;
impl Read for ReconcileStates {
    type Output = Vec<super::ReconcileState>;
    async fn execute<S: Tables>(self, store: &S) -> Result<Self::Output, S::Error> {
        store
            .scan(super::ScanFields::Reconcile, |r| Some(r.reconcile_state()))
            .await
    }
}
