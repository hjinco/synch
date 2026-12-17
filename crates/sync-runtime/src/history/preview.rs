use super::*;
use crate::blob::{self, Fetch};
use crate::{realtime::ReadSource, scheduler::StoreWatch};
use sync_content::ports;
use sync_platform::Bytes;

pub trait PreviewHost: Reader {
    type Fetch: Fetch<Error = Self::Error>;
    type Text;

    fn fetch(&self, store: StoreWatch, source: ReadSource) -> Result<Self::Fetch, Self::Error>;
    fn text(
        &self,
        bytes: &<Self::Fetch as ports::Hash>::Bytes,
    ) -> Result<Option<Self::Text>, Self::Error>;
}

pub struct Rendered<B, T> {
    pub path: String,
    pub reason: Option<String>,
    pub captured_at: Option<f64>,
    pub content: Content<B, T>,
}

pub enum Content<B, T> {
    Image { mime: &'static str, bytes: B },
    Text(T),
    Unavailable(&'static str),
}

type Output<H> =
    Rendered<<<H as PreviewHost>::Fetch as ports::Hash>::Bytes, <H as PreviewHost>::Text>;

impl<E> History<E> {
    pub async fn preview_version<H: PreviewHost<Error = E>, L: Local<Error = E>>(
        &self,
        local: &L,
        host: &H,
        path: String,
        version: Version,
    ) -> Result<Output<H>, E> {
        let entry = active(self.during(local.entry(&path)).await?).map_err(L::invalid)?;
        self.preview(
            host,
            ReadSource::Standalone,
            &entry.entry_id,
            Some(version),
            path,
        )
        .await
    }

    pub async fn preview_deleted<H: PreviewHost<Error = E>>(
        &self,
        sessions: &impl Sessions<Error = E>,
        host: &H,
        id: &str,
        fallback: String,
    ) -> Result<Output<H>, E> {
        let (source, version) = self
            .session(sessions, async |session| {
                let source = ReadSource::Session(session.protocol()?);
                Ok((source, self.latest(&session, id).await?))
            })
            .await?;
        self.preview(host, source, id, version, fallback).await
    }

    pub(super) async fn preview<H: PreviewHost<Error = E>>(
        &self,
        host: &H,
        source: ReadSource,
        id: &str,
        version: Option<Version>,
        fallback: String,
    ) -> Result<Output<H>, E> {
        if let Some(v) = version.as_ref()
            && let Some(blob_id) = v.content_blob()
        {
            let metadata = self
                .during(host.decrypt(&v.encrypted_metadata, v.context(id)))
                .await?;
            let fetch = host.fetch(self.store.clone(), source)?;
            let bytes = self
                .during(blob::download(
                    &fetch,
                    blob_id,
                    metadata.hash.as_deref(),
                    "Version preview hash does not match metadata.",
                    false,
                ))
                .await?
                .bytes;
            let content = classify(bytes, |bytes| host.text(bytes))?;
            self.check()?;
            return Ok(Rendered {
                path: metadata.path,
                reason: Some(v.reason.clone()),
                captured_at: Some(v.captured_at),
                content,
            });
        }
        Ok(Rendered {
            path: fallback,
            captured_at: version.as_ref().map(|v| v.captured_at),
            reason: version.map(|v| v.reason),
            content: Content::Unavailable("This version has no previewable content."),
        })
    }
}

fn classify<B: Bytes, T, E>(
    bytes: B,
    text: impl FnOnce(&B) -> Result<Option<T>, E>,
) -> Result<Content<B, T>, E> {
    // Only the signature needs to cross the host buffer boundary.
    let mut header = [0; 12];
    let n = bytes.len().min(header.len());
    bytes.read(0, &mut header[..n]);
    if let Some(mime) = image_type(&header[..n]) {
        return Ok(Content::Image { mime, bytes });
    }
    Ok(match text(&bytes)? {
        Some(text) => Content::Text(text),
        None => Content::Unavailable("This version is not a UTF-8 text file."),
    })
}
