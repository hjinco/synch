use super::*;

impl Page {
    pub(crate) fn request(id: &str, before: Option<&Cursor>, limit: u32) -> serde_json::Value {
        serde_json::json!({"entryId":id,"before":before,"limit":limit})
    }

    pub(crate) fn validate(&self, id: &str, before: Option<&Cursor>) -> Result<(), &'static str> {
        if self.entry_id != id {
            return Err("Version history returned a different entry.");
        }
        if let (Some(previous), Some(next)) = (before, self.next_before.as_ref())
            && next >= previous
        {
            return Err("Version history returned a cursor that did not advance.");
        }
        Ok(())
    }
}

/// Fetch one validated page at a time. Some hosts do not support retained
/// reads. A missing page ends the search without authorizing a download.
pub(crate) async fn find_version<E>(
    matches: impl Fn(&Version) -> bool,
    fetch: impl AsyncFn(Option<&Cursor>, u32) -> Result<Option<Page>, E>,
) -> Result<Option<Version>, E> {
    let mut before = None;
    while let Some(page) = fetch(before.as_ref(), 25).await? {
        if let Some(version) = page.versions.into_iter().find(&matches) {
            return Ok(Some(version));
        }
        let Some(next) = page.next_before else {
            break;
        };
        before = Some(next);
    }
    Ok(None)
}

impl<E> History<E> {
    pub(super) async fn page<I: Transport<Error = E>>(
        &self,
        io: &I,
        id: &str,
        before: Option<&Cursor>,
        limit: u32,
    ) -> Result<Page, E> {
        let payload = Page::request(id, before, limit);
        let mut page: Page = self
            .request(io, Request::Versions, &payload, I::decode)
            .await?;
        for version in &mut page.versions {
            if io.protocol()? == sync_protocol::realtime::SyncProtocol::V2 {
                // A v2 server may also project a whole root. Keep its v2 route.
                version.content_ref = None;
            } else if version.op == Operation::Upsert && version.content_ref.is_none() {
                return Err(I::invalid("Missing retained content reference"));
            }
        }
        page.validate(id, before).map_err(I::invalid)?;
        Ok(page)
    }

    pub(super) async fn latest<I: Transport<Error = E>>(
        &self,
        io: &I,
        id: &str,
    ) -> Result<Option<Version>, E> {
        find_version(
            |v| {
                v.op == Operation::Upsert && (v.content_ref.is_some() || v.content_blob().is_some())
            },
            async |before, limit| self.page(io, id, before, limit).await.map(Some),
        )
        .await
    }
}
