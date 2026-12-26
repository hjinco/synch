//! One read ID per attempt, scoped to the exact entry revision. GETs do
//! not renew the 15 minute lease. Count request time against its lifetime.
use super::*;
use futures_util::lock::Mutex;
use std::cell::Cell;

const LEASE_MS: f64 = 15. * 60_000.;

pub(super) struct Lease<'a, 't, H: Host, T> {
    pub(super) engine: &'a Blocks<'t, H, T>,
    pub(super) path: &'a str,
    direction: Direction,
    pub read: http::Read,
    acquire: http::Request,
    // A lost acquire reply still requires release, but cannot authorize
    // a GET. Only the last acknowledged request extends the deadline.
    requested: Cell<bool>,
    started: Cell<Option<f64>>,
    renewal: Mutex<Option<H::Error>>,
}

impl<'a, 't, H: Host, T: Tables<Error: Into<H::Error>>> Lease<'a, 't, H, T> {
    pub fn new(
        engine: &'a Blocks<'t, H, T>,
        path: &'a str,
        direction: Direction,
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
            direction,
            read,
            acquire: read.acquire(entry, revision).map_err(H::invalid)?,
            requested: Cell::new(false),
            started: Cell::new(None),
            renewal: Mutex::new(None),
        })
    }

    pub(super) fn ensure_active(&self) -> Result<(), H::Error> {
        self.engine.check(self.path, self.direction)?;
        if !self
            .started
            .get()
            .is_some_and(|start| (0.0..LEASE_MS).contains(&(self.engine.host.now() - start)))
        {
            return Err(H::invalid("Manifest read lease expired"));
        }
        Ok(())
    }

    fn current(&self) -> bool {
        const RENEW_AFTER_MS: f64 = LEASE_MS / 2.;
        self.started
            .get()
            .is_some_and(|start| (0.0..RENEW_AFTER_MS).contains(&(self.engine.host.now() - start)))
    }

    pub async fn renew(&self) -> Result<(), H::Error> {
        if self.current() {
            return Ok(());
        }
        // Only the renewing lane may request a control permit. Its peers
        // wait without holding a bulk HTTP slot, then share the outcome.
        let mut failure = self.renewal.lock().await;
        if let Some(error) = failure.as_ref() {
            return Err(error.clone());
        }
        if self.current() {
            return Ok(());
        }
        let engine = self.engine;
        let result = engine
            .control(ResourceStage::Http, async {
                if self.started.get().is_some() {
                    self.ensure_active()?;
                }
                let sent = engine.host.now();
                self.requested.set(true);
                engine
                    .execute(self.path, self.direction, &self.acquire, None)
                    .await?;
                self.started.set(Some(sent));
                Ok(())
            })
            .await;
        if let Err(error) = &result {
            *failure = Some(error.clone());
        }
        result
    }

    pub async fn get(
        &self,
        lane: &Blocks<'_, H, T>,
        request: http::Request,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        // Queueing for a bulk slot can consume the remaining lease. Return
        // that permit before requesting an independent renewal. Retry
        // once so a stalled acquisition cannot cause endless renewals.
        for _ in 0..2 {
            self.renew().await?;
            let reply = lane
                .stage(ResourceStage::Http, async {
                    if !self.current() {
                        return Ok(None);
                    }
                    lane.check(self.path, self.direction)?;
                    lane.execute(self.path, self.direction, &request, None)
                        .await
                        .map(Some)
                })
                .await?;
            if let Some(reply) = reply {
                self.ensure_active()?;
                return Ok(reply);
            }
        }
        Err(H::invalid("Read lease renewal took too long"))
    }

    pub async fn object(
        &self,
        lane: &Blocks<'_, H, T>,
        id: Id,
        page: Option<Id>,
        limit: usize,
    ) -> Result<Charged<H::Bytes>, H::Error> {
        let request = self.read.object(id, page, limit).map_err(H::invalid)?;
        let _demand = lane.transport(limit)?;
        match self.get(lane, request).await? {
            Reply::Ciphertext(bytes) => lane.grant()?.track(bytes),
            _ => Err(H::invalid("Missing manifest object")),
        }
    }

    pub async fn finish<R>(self, result: Result<R, H::Error>) -> Result<R, H::Error> {
        if !self.requested.get() {
            return result;
        }
        let engine = self.engine;
        let release = async {
            let result = release_read(
                engine.host.clone(),
                self.path.to_owned(),
                self.direction,
                self.read,
            )
            .await;
            self.requested.set(false);
            result
        };
        // A cancelled budget cannot admit new stages. Release this exact
        // read ID using the original session even on a lost acquire reply.
        let released = if engine.pipeline.is_some() && engine.check_generation().is_ok() {
            engine.control(ResourceStage::Http, release).await
        } else {
            release.await
        };
        let value = result?;
        released?;
        Ok(value)
    }

    pub async fn previous(
        &self,
        file: FileDigest,
        source: &mut impl Source<Error = H::Error>,
    ) -> Result<Option<Manifest>, H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let root = self.read.root;
        let bytes = self.object(engine, root, None, MAX_INDEX_CIPHER).await?;
        let opened = engine
            .crypto(cipher.open_manifest(root, file, &bytes))
            .await?;
        drop(bytes);
        if let Members::Pages(pages) = opened.manifest().members() {
            // An oversized base needs available scratch storage.
            if !engine
                .stage(ResourceStage::Disk, source.prepare_previous(pages.len()))
                .await?
            {
                return Ok(None);
            }
            for (i, d) in pages.iter().enumerate() {
                let bytes = self.object(engine, d.id, None, MAX_INDEX_CIPHER).await?;
                let page = engine.crypto(cipher.open_page(&opened, i, &bytes)).await?;
                drop(bytes);
                if !engine
                    .stage(ResourceStage::Disk, source.remember(d.id, page))
                    .await?
                {
                    return Ok(None);
                }
            }
        }
        Ok(Some(opened.manifest().clone()))
    }
}

async fn release_read<H: Host>(
    host: H,
    path: String,
    direction: Direction,
    read: http::Read,
) -> Result<(), H::Error> {
    let check = host.clone();
    read.release()
        .send_held(host.http(), None, Hold::current(), move || {
            check.session(&path, direction)
        })
        .await?;
    Ok(())
}

impl<H: Host, T> Drop for Lease<'_, '_, H, T> {
    fn drop(&mut self) {
        if self.requested.get() {
            let release = release_read(
                self.engine.host.clone(),
                self.path.to_owned(),
                self.direction,
                self.read,
            );
            self.engine.host.cleanup(async move {
                let _ = release.await;
            });
        }
    }
}
