use super::*;

#[allow(async_fn_in_trait)]
pub trait Local: Prepare {
    async fn entry(&self, path: &str) -> Result<Option<Active>, Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait Sessions {
    type Error;
    type Session: Restore<Error = Self::Error>;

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
    versions: Vec<Version>,
    has_more: bool,
    next_before: Option<Cursor>,
}

pub async fn list_versions<L: Local>(
    local: &L,
    sessions: &impl Sessions<Error = L::Error>,
    path: String,
    before: Option<Cursor>,
    limit: u32,
) -> Result<Option<VersionsPage>, L::Error> {
    let Some(entry) = listed(local.entry(&path).await?) else {
        return Ok(None);
    };
    sessions
        .with_session(async |session| {
            let page = page(&session, &entry.entry_id, before.as_ref(), limit).await?;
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

pub async fn restore_version<L: Local>(
    local: &L,
    sessions: &impl Sessions<Error = L::Error>,
    path: &str,
    version: Version,
) -> Result<(), L::Error> {
    // Reject dirty entries and reseal metadata before opening a socket.
    let entry = active(local.entry(path).await?).map_err(L::invalid)?;
    let prepared = prepare_active(local, entry, version).await?;
    sessions
        .with_session(async |session| restore_active(&session, prepared).await)
        .await
}

pub async fn restore_entries<L: Local>(
    local: &L,
    sessions: &impl Sessions<Error = L::Error>,
    entries: Vec<Entry>,
) -> Result<Restored, L::Error> {
    sessions
        .with_session(async |session| restore_deleted(local, &session, entries).await)
        .await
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

#[allow(async_fn_in_trait)]
pub trait Trash: Errors {
    async fn list_deleted(
        &self,
        before: Option<&DeletedCursor>,
        limit: u32,
    ) -> Result<DeletedPage<Deleted>, Self::Error>;
    async fn purge(&self, entries: &[Entry]) -> Result<Option<Vec<PurgeReply>>, Self::Error>;
}

pub async fn list_deleted<S: Sessions>(
    reader: &impl Reader<Error = S::Error>,
    sessions: &S,
    before: Option<DeletedCursor>,
    limit: u32,
) -> Result<DeletedPage<DeletedFile>, S::Error>
where
    S::Session: Trash,
{
    sessions
        .with_session(async |session| {
            let page = session.list_deleted(before.as_ref(), limit).await?;
            Ok(DeletedPage {
                entries: deleted(reader, page.entries).await?,
                has_more: page.has_more,
                next_before: page.next_before,
            })
        })
        .await
}

pub async fn purge_entries<S: Sessions>(
    sessions: &S,
    entries: Vec<Entry>,
) -> Result<Purged, S::Error>
where
    S::Session: Trash,
{
    sessions
        .with_session(async |session| {
            let replies = session.purge(&entries).await?;
            purged(&entries, replies).map_err(S::Session::invalid)
        })
        .await
}
