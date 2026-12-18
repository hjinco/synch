//! One read ID per attempt, scoped to the exact entry revision. GETs do
//! not renew the 15 minute lease. Count request time against its lifetime.
use super::*;

pub(super) struct Lease<'a, 't, H: Host, T> {
    pub(super) engine: &'a Blocks<'t, H, T>,
    pub(super) path: &'a str,
    upload: bool,
    pub read: http::Read,
    acquire: http::Request,
    started: Option<f64>,
}

impl<'a, 't, H: Host, T: Tables<Error: Into<H::Error>>> Lease<'a, 't, H, T> {
    pub fn new(
        engine: &'a Blocks<'t, H, T>,
        path: &'a str,
        upload: bool,
        root: Id,
        entry: Id,
        revision: u64,
    ) -> Result<Self, H::Error> {
        let read = http::Read {
            root,
            read: engine.host.uuid()?,
        };
        Ok(Self {
            engine,
            path,
            upload,
            read,
            acquire: read.acquire(entry, revision).map_err(H::invalid)?,
            started: None,
        })
    }

    pub async fn renew(&mut self) -> Result<(), H::Error> {
        const RENEW_AFTER_MS: f64 = 15. * 60_000. / 2.;
        let now = self.engine.host.now();
        if !self
            .started
            .is_some_and(|start| (0.0..RENEW_AFTER_MS).contains(&(now - start)))
        {
            self.engine
                .send(self.path, self.upload, &self.acquire, None)
                .await?;
            self.started = Some(now);
        }
        Ok(())
    }

    pub async fn get(&mut self, request: http::Request) -> Result<Reply<H::Bytes>, H::Error> {
        self.renew().await?;
        self.engine
            .send(self.path, self.upload, request, None)
            .await
    }

    pub async fn object(
        &mut self,
        id: Id,
        page: Option<Id>,
        limit: usize,
    ) -> Result<Charged<H::Bytes>, H::Error> {
        let request = self.read.object(id, page, limit).map_err(H::invalid)?;
        match self.get(request).await? {
            Reply::Ciphertext(bytes) => self.engine.grant()?.track(bytes),
            _ => Err(H::invalid("Missing manifest object")),
        }
    }

    pub async fn finish<R>(self, result: Result<R, H::Error>) -> Result<R, H::Error> {
        // Attempt cleanup even if the transfer budget was cancelled or
        // the acquire reply was lost. Never switch to another protocol.
        let host = self.engine.host.clone();
        let path = self.path.to_owned();
        let release = self
            .read
            .release()
            .send(self.engine.host.http(), None, move || {
                host.session(&path, self.upload)
            })
            .await;
        let value = result?;
        release?;
        Ok(value)
    }

    pub async fn previous(
        &mut self,
        file: FileDigest,
        source: &mut impl Source<Error = H::Error>,
    ) -> Result<Option<Manifest>, H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let root = self.read.root;
        let bytes = self.object(root, None, MAX_INDEX_CIPHER).await?;
        let opened = cipher
            .open_manifest(root, file, &bytes)
            .await
            .map_err(|e| e.into_host(H::invalid))?;
        if let Members::Pages(pages) = opened.manifest().members() {
            // Reuse is optional. A small edit can replace a very large base.
            if !source.can_index(pages.len()) {
                return Ok(None);
            }
            for (i, d) in pages.iter().enumerate() {
                let bytes = self.object(d.id, None, MAX_INDEX_CIPHER).await?;
                let page = cipher
                    .open_page(&opened, i, &bytes)
                    .await
                    .map_err(|e| e.into_host(H::invalid))?;
                source.remember(d.id, page).await?;
            }
        }
        Ok(Some(opened.manifest().clone()))
    }
}
