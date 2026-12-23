//! One read ID per attempt, scoped to the exact entry revision. GETs do
//! not renew the 15 minute lease. Count request time against its lifetime.
use super::*;
use std::{
    cell::RefCell,
    future::poll_fn,
    task::{Poll, Waker},
};

const LEASE_MS: f64 = 15. * 60_000.;

#[derive(Default)]
struct LeaseState {
    started: Option<f64>,
    renewing: bool,
    waiters: Vec<Waker>,
}

struct RenewGuard<'a>(&'a RefCell<LeaseState>);
impl Drop for RenewGuard<'_> {
    fn drop(&mut self) {
        let waiters = {
            let mut state = self.0.borrow_mut();
            state.renewing = false;
            std::mem::take(&mut state.waiters)
        };
        for waker in waiters {
            waker.wake();
        }
    }
}

pub(super) struct Lease<'a, 't, H: Host, T> {
    pub(super) engine: &'a Blocks<'t, H, T>,
    pub(super) path: &'a str,
    upload: bool,
    pub read: http::Read,
    acquire: http::Request,
    state: RefCell<LeaseState>,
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
            state: RefCell::default(),
        })
    }

    pub(super) fn ensure_active(&self) -> Result<(), H::Error> {
        self.engine.check(self.path, self.upload)?;
        if !self
            .state
            .borrow()
            .started
            .is_some_and(|start| (0.0..LEASE_MS).contains(&(self.engine.host.now() - start)))
        {
            return Err(H::invalid("Manifest read lease expired"));
        }
        Ok(())
    }

    fn current(&self) -> bool {
        const RENEW_AFTER_MS: f64 = LEASE_MS / 2.;
        self.state
            .borrow()
            .started
            .is_some_and(|start| (0.0..RENEW_AFTER_MS).contains(&(self.engine.host.now() - start)))
    }

    pub async fn renew(&self) -> Result<(), H::Error> {
        loop {
            if self.current() {
                return Ok(());
            }
            let wait = {
                let mut state = self.state.borrow_mut();
                if state.renewing {
                    true
                } else {
                    state.renewing = true;
                    false
                }
            };
            if wait {
                poll_fn(|cx| {
                    let mut state = self.state.borrow_mut();
                    if state.renewing {
                        state.waiters.push(cx.waker().clone());
                        Poll::Pending
                    } else {
                        Poll::Ready(())
                    }
                })
                .await;
                continue;
            }
            let _guard = RenewGuard(&self.state);
            let engine = self.engine;
            engine
                .control(ResourceStage::Http, async {
                    if self.state.borrow().started.is_some() {
                        self.ensure_active()?;
                    }
                    let now = engine.host.now();
                    self.state.borrow_mut().started = Some(now);
                    engine
                        .execute(self.path, self.upload, &self.acquire, None)
                        .await?;
                    Ok(())
                })
                .await?;
            return Ok(());
        }
    }

    pub async fn get(&self, request: http::Request) -> Result<Reply<H::Bytes>, H::Error> {
        // Queueing for a bulk slot can consume the remaining lease. Return
        // that permit before requesting an independent renewal. Retry
        // once so a stalled acquisition cannot cause endless renewals.
        for _ in 0..2 {
            self.renew().await?;
            let reply = self
                .engine
                .stage(ResourceStage::Http, async {
                    if !self.current() {
                        return Ok(None);
                    }
                    self.engine
                        .execute(self.path, self.upload, &request, None)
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

    pub async fn object_pipelined(
        &self,
        id: Id,
        page: Option<Id>,
        limit: usize,
        window: usize,
        slot_grant: Option<Grant<H>>,
    ) -> Result<Charged<H::Bytes>, H::Error> {
        let request = self.read.object(id, page, limit).map_err(H::invalid)?;
        let reply = {
            let mut result = None;
            for _ in 0..2 {
                self.renew().await?;
                let reply = self
                    .engine
                    .http_stage(window, async {
                        if !self.current() {
                            return Ok(None);
                        }
                        let hold = match &slot_grant {
                            Some(grant) => grant.hold(limit as u64)?,
                            None => self.engine.grant()?.hold(limit as u64)?,
                        };
                        self.engine
                            .execute_held(self.path, self.upload, &request, None, hold)
                            .await
                            .map(Some)
                    })
                    .await?;
                if let Some(reply) = reply {
                    self.ensure_active()?;
                    result = Some(reply);
                    break;
                }
            }
            result.ok_or_else(|| H::invalid("Read lease renewal took too long"))?
        };
        match reply {
            Reply::Ciphertext(bytes) => match slot_grant {
                Some(grant) => {
                    let cap = bytes.capacity_bytes();
                    if cap <= limit as u64 {
                        grant.track(bytes)
                    } else {
                        drop(grant);
                        if let Some(bigger) = self.engine.host.budget().try_request_bulk(cap)? {
                            bigger.track(bytes)
                        } else {
                            self.engine.grant()?.track(bytes)
                        }
                    }
                }
                None => self.engine.grant()?.track(bytes),
            },
            _ => Err(H::invalid("Missing manifest object")),
        }
    }

    pub async fn finish<R>(self, result: Result<R, H::Error>) -> Result<R, H::Error> {
        let engine = self.engine;
        let release = async {
            let result = release_read(
                engine.host.clone(),
                self.path.to_owned(),
                self.upload,
                self.read,
            )
            .await;
            self.state.borrow_mut().started = None;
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
        let bytes = self.object(root, None, MAX_INDEX_CIPHER).await?;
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
                let bytes = self.object(d.id, None, MAX_INDEX_CIPHER).await?;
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
    upload: bool,
    read: http::Read,
) -> Result<(), H::Error> {
    let check = host.clone();
    read.release()
        .send_held(host.http(), None, Hold::current(), move || {
            check.session(&path, upload)
        })
        .await?;
    Ok(())
}

impl<H: Host, T> Drop for Lease<'_, '_, H, T> {
    fn drop(&mut self) {
        if self.state.get_mut().started.is_some() {
            let release = release_read(
                self.engine.host.clone(),
                self.path.to_owned(),
                self.upload,
                self.read,
            );
            self.engine.host.cleanup(async move {
                let _ = release.await;
            });
        }
    }
}
