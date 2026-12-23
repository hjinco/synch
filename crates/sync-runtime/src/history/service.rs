use super::*;
use crate::operations::{ScanHost, history_mutation};
use sync_vault_store::{self as store, Tables, read};

/// Platform stores share the entry and dirty queries. The vault key stays
/// with the host that authenticates and reseals the historical metadata.
#[allow(async_fn_in_trait)]
pub trait Stored: Errors {
    fn tables(&self) -> &impl Tables<Error: Into<Self::Error>>;
    async fn rebind(
        &self,
        envelope: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, Self::Error>;
}
impl<I: Stored> Local for I {
    async fn entry(&self, path: &str) -> Result<Option<Active>, Self::Error> {
        store::query(self.tables(), read::EntryAt(path.into()))
            .await
            .map(|row| {
                row.map(|r| Active {
                    entry_id: r.entry_id,
                    revision: r.revision,
                    deleted: r.deleted,
                })
            })
            .map_err(Into::into)
    }
}
impl<I: Stored> Prepare for I {
    async fn dirty(&self, id: &str) -> Result<bool, Self::Error> {
        let row = store::query(self.tables(), read::dirty(id.into()))
            .await
            .map_err(Into::into)?;
        Ok(row.is_some())
    }
    async fn reseal(
        &self,
        envelope: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, Self::Error> {
        self.rebind(envelope, source, target).await
    }
}

#[allow(async_fn_in_trait)]
pub trait Local: Prepare {
    async fn entry(&self, path: &str) -> Result<Option<Active>, Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait Sessions {
    type Error;
    type Session: Transport<Error = Self::Error> + Recovery;

    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Self::Session) -> Result<T, Self::Error>,
    ) -> Result<T, Self::Error>;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionsPage {
    path: String,
    dirty: bool,
    pub versions: Vec<Version>,
    has_more: bool,
    pub next_before: Option<Cursor>,
}

impl<E> History<E> {
    pub async fn list_versions<L: Local<Error = E>>(
        &self,
        local: &L,
        sessions: &impl Sessions<Error = E>,
        path: String,
        before: Option<Cursor>,
        limit: u32,
    ) -> Result<Option<VersionsPage>, E> {
        let Some(entry) = listed(self.during(local.entry(&path)).await?) else {
            return Ok(None);
        };
        self.session(sessions, async |session| {
            let page = self
                .page(&session, &entry.entry_id, before.as_ref(), limit)
                .await?;
            Ok(Some(VersionsPage {
                path,
                dirty: local.dirty(&entry.entry_id).await?,
                versions: page.versions,
                has_more: page.has_more,
                next_before: page.next_before,
            }))
        })
        .await
    }

    // Open the local store and decode host input only after scan, recovery
    // and queue admission have succeeded.
    pub async fn restore_version<L: Local<Error = E>>(
        &self,
        host: impl ScanHost<Error = E>,
        sessions: &impl Sessions<Error = E>,
        path: &str,
        open: impl FnOnce() -> Result<(L, Version), E>,
    ) -> Result<(), E> {
        self.check()?;
        history_mutation(host, async |_| {
            let (local, version) = open()?;
            self.restore_listed(&local, sessions, path, version).await
        })
        .await?;
        self.check()
    }

    pub(super) async fn restore_listed<L: Local<Error = E>>(
        &self,
        local: &L,
        sessions: &impl Sessions<Error = E>,
        path: &str,
        version: Version,
    ) -> Result<(), E> {
        let entry = listed(self.during(local.entry(path)).await?)
            .ok_or_else(|| L::invalid("The active file is not synced."))?;
        self.require_clean(local, &entry).await?;
        self.session(sessions, async |session| {
            if session.protocol()? == crate::realtime::SyncProtocol::V3 {
                return self
                    .during(session.restore_v3(path, &entry, &version))
                    .await;
            }
            if version.content_ref.is_some() {
                return Err(L::invalid(
                    "Cannot restore v3 history with a legacy request",
                ));
            }
            let prepared = self.prepare_active(local, entry, version).await?;
            self.restore_active(&session, prepared).await
        })
        .await
    }

    pub async fn restore_entries<L: Local<Error = E>>(
        &self,
        host: impl ScanHost<Error = E>,
        sessions: &impl Sessions<Error = E>,
        open: impl FnOnce() -> Result<(L, Vec<Entry>), E>,
    ) -> Result<Restored, E> {
        self.check()?;
        let result = history_mutation(host, async |_| {
            let (local, entries) = open()?;
            self.session(sessions, async |session| {
                self.restore_deleted(&local, &session, entries).await
            })
            .await
        })
        .await?;
        self.check()?;
        Ok(result)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedCursor {
    pub deleted_at: f64,
    pub entry_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedPage<T> {
    pub entries: Vec<T>,
    pub has_more: bool,
    pub next_before: Option<DeletedCursor>,
}

impl<E> History<E> {
    pub async fn list_deleted<S: Sessions<Error = E>>(
        &self,
        reader: &impl Reader<Error = E>,
        sessions: &S,
        before: Option<DeletedCursor>,
        limit: u32,
    ) -> Result<DeletedPage<DeletedFile>, E> {
        self.session(sessions, async |session| {
            let payload = serde_json::json!({"before":before,"limit":limit});
            let page: DeletedPage<Deleted> = self
                .request(&session, Request::Deleted, &payload, S::Session::decode)
                .await?;
            Ok(DeletedPage {
                entries: self
                    .deleted(reader, page.entries, session.protocol()?)
                    .await?,
                has_more: page.has_more,
                next_before: page.next_before,
            })
        })
        .await
    }

    pub async fn purge_entries<S: Sessions<Error = E>>(
        &self,
        sessions: &S,
        entries: Vec<Entry>,
    ) -> Result<Purged, E> {
        self.session(sessions, async |session| {
            let replies = self.batch(&session, Request::Purge, &entries).await?;
            purged(&entries, replies).map_err(S::Session::invalid)
        })
        .await
    }
}
