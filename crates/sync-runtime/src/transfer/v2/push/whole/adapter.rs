//! Adapt native and Wasm whole-file hosts to the shared push queue.
use crate::transfer::events::FileStatus::*;
use crate::{SessionStore, execution::mutation::Writer};
use crate::{
    execution::admission::Admission,
    transfer::v2::push::{
        Candidate,
        acceptance::{self, ApplyError},
        adapter::{Batch, Host, Policy, Session},
        blocked::Reason,
        commit,
        ports::{MetadataContext, MetadataCrypto},
        service::*,
        storage::{Backend, BatchStore},
        whole::{
            self, Open, Staged, WholeFile,
            payload::{self, Host as _, Upload as Content},
            prepare,
            uploads::{PendingPut, Uploads, Verified},
        },
        workspace::*,
    },
};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_content::{Context, Operation, blob::LogicalBytes, ports::Stages as _, upload::Host as _};
use sync_protocol::realtime::{Request as SocketRequest, V2Request};
use sync_vault_store::{self as store, Stat};

struct Drain<'a, H: Host, R, T> {
    session: Session<T>,
    uploads: &'a Uploads,
    report: &'a dyn Fn(crate::Progress) -> Result<(), H::Error>,
    generation: Option<u64>,
    policy: R,
    host: H,
    changes: crate::transfer::v2::push::blocked::Changes,
}
impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> Drain<'_, H, R, T> {
    fn workspace(&self) -> Workspace<'_, H::Store, H::Owners, H::Files, H::Writer, R> {
        Workspace {
            policy: &self.policy,
            state: &self.session.state,
            writer: self.host.writer(),
            owners: self.host.owners(),
            store: self.host.store(),
            files: self.host.files(),
        }
    }
}

impl Uploads {
    pub(crate) async fn drain<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>>(
        &self,
        host: H,
        cursor: u64,
        batch: Batch<'_, H::Error>,
        session: Session<T>,
        policy: R,
        rescan: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<PushResult, H::Error> {
        policy.check_push()?;
        let service = PushService::new(cursor, batch.priority, batch.workers);
        if let Some(run) = batch.generation {
            policy.watch_push(run, &service.admission());
        }
        let io = Drain {
            session,
            uploads: self,
            report: batch.report,
            generation: batch.generation,
            policy,
            host,
            changes: Default::default(),
        };
        let result = service
            .push_pending(&io, async || {
                io.policy.check_push()?;
                rescan().await?;
                io.policy.check_push()
            })
            .await;
        io.changes
            .finish(result, || {
                io.policy.check_attachment()?;
                io.host.notify_blocked()
            })
            .and_then(|result| {
                io.policy.check_push()?;
                Ok(result)
            })
    }
}

type Item<H> = Rc<File<<H as Host>::Uploads>>;
struct File<U: payload::Host> {
    request: whole::Request,
    encrypted_metadata: String,
    input: OnceCell<prepare::Input>,
    upload: RefCell<Option<Rc<Content<U>>>>,
}
impl<U: payload::Host> File<U> {
    fn candidate(row: store::Mutation) -> Result<(Candidate, Rc<Self>), U::Error> {
        if row.v3.is_some() || row.base_v3.is_some() {
            return Err(U::invalid("Cannot dispatch a v3 mutation via legacy sync"));
        }
        let candidate = Candidate {
            entry_id: row.entry_id.clone(),
            blocked: row.status == Some(store::Status::Blocked),
        };
        let request = whole::Request {
            mutation_id: row.mutation_id,
            entry_id: row.entry_id,
            mutation: whole::Mutation {
                op: row.op,
                base_revision: row.base_revision,
                blob_id: row.blob_id,
                hash: row.hash,
                base_blob_id: row.base_blob_id,
                base_hash: row.base_hash,
            },
        };
        Ok((
            candidate,
            Rc::new(Self {
                request,
                encrypted_metadata: row.encrypted_metadata,
                input: OnceCell::new(),
                upload: RefCell::default(),
            }),
        ))
    }

    fn input(&self) -> Result<&prepare::Input, U::Error> {
        self.input
            .get()
            .ok_or_else(|| U::invalid("Missing authenticated push metadata"))
    }

    fn op(&self) -> Operation {
        self.request.mutation.op
    }
    /// Diagnostics name the file only after its metadata is authenticated.
    fn path(&self) -> &str {
        self.input
            .get()
            .map_or("<unavailable>", |input| input.path())
    }

    fn upload(&self) -> Option<Rc<Content<U>>> {
        self.upload.borrow().clone()
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> FileIo
    for Drain<'_, H, R, T>
{
    type File = Item<H>;
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::Uploads::invalid(message)
    }
    async fn authenticate(&self, file: &Item<H>) -> Result<(), H::Error> {
        let mutation = &file.request.mutation;
        let context = Context::pending(
            &file.request.entry_id,
            mutation.op,
            mutation.blob_id.as_deref(),
            mutation.base_revision,
        )
        .ok_or_else(|| Self::invalid("Invalid pending revision"))?;
        let metadata = self
            .host
            .uploads()
            .cipher()
            .decrypt_metadata(&file.encrypted_metadata, &context)
            .await
            .map_err(|error| error.into_host(H::Uploads::invalid))?;
        let input = prepare::Input::new(file.request.clone(), metadata.path, metadata.hash);
        file.input
            .set(input)
            .map_err(|_| Self::invalid("Push file opened twice"))
    }
    fn mutation_id(&self, file: &Item<H>) -> String {
        file.request.mutation_id.clone()
    }
    fn failed(&self, file: &Item<H>, reason: &str) -> Result<(), H::Error> {
        self.host
            .event(file.op(), file.path(), FileSyncFailed { reason })
    }
    fn release(&self, file: &Item<H>) {
        if let Some(upload) = file.upload.borrow_mut().take() {
            upload.release();
        }
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> WholeFile
    for Drain<'_, H, R, T>
{
    async fn open(&self, file: &Item<H>) -> Result<Open, H::Error> {
        self.host.event(file.op(), file.path(), FileSyncStarted)?;
        self.workspace()
            .open(file.input()?, self.host.check_hidden())
            .await
    }
    async fn block(&self, file: &Item<H>, block: Reason) -> Result<(), H::Error> {
        if self
            .workspace()
            .block(file.input()?.request(), block)
            .await?
        {
            self.changes.record();
        }
        Ok(())
    }
    async fn prepare(
        &self,
        file: &Item<H>,
        plan: prepare::UploadPlan<'_>,
        admission: &Admission,
    ) -> Result<Staged, H::Error> {
        let input = file.input()?;
        let path = input.path();
        let stat: Option<Stat> = self.host.stat(path).await?;
        let plaintext = match &stat {
            Some(stat) => Some(stat.size),
            None => match self.host.file_size(path).await? {
                Some(size) => Some(size),
                None => self
                    .workspace()
                    .store
                    .entry(input.entry_id())
                    .await?
                    .and_then(|row| row.local_size),
            },
        };
        let source = payload::SourceInfo {
            bytes: plaintext.map(LogicalBytes),
            mtime: stat.map(|s| s.mtime),
        };
        if admission.stopped() {
            return Ok(Staged::Cancelled);
        }
        // Reprice pending edits from the current stat. Unknown or unsupported
        // snapshots stay pending without blocking the rest of the drain.
        let budget = self.host.uploads().retry_cache().budget();
        if (budget.resource_limits().is_some() || self.host.uploads().uses_snapshot())
            && !source
                .bytes
                .is_some_and(|size| payload::upload_fits(budget, size.0))
        {
            return Ok(Staged::Deferred);
        }
        let transfer = self
            .host
            .transfer(plan.path, source.bytes.map(|size| size.0))?;
        let request = payload::Request {
            path: plan.path,
            identity: plan.identity,
            metadata: &file.encrypted_metadata,
            source,
        };
        let reserve = Content::reserve(self.host.uploads().clone(), request, transfer);
        let Some(upload) = admission.reserve(input.entry_id(), reserve).await? else {
            return Ok(Staged::Cancelled);
        };
        let upload = Rc::new(upload);
        *file.upload.borrow_mut() = Some(upload.clone());
        if admission.stopped() || self.interrupted()? {
            return Ok(Staged::Cancelled);
        }
        let staged = self.uploads.prepare(
            upload.as_ref(),
            &self.session.vault,
            plan.identity.blob_id(),
            plan.reuse_base,
            plan.retain_ciphertext,
        );
        self.workspace()
            .stage(
                input,
                staged,
                |verified| match verified {
                    Verified::Put(put) => Staged::Pending(put),
                    Verified::Reuse(proof) => Staged::Ready(upload.ready(&file.request, proof)),
                },
                || self.release(file),
            )
            .await
    }
    async fn upload(&self, file: &Item<H>, put: PendingPut) -> Result<Staged, H::Error> {
        let input = file.input()?;
        let upload = file
            .upload()
            .ok_or_else(|| Self::invalid("Missing prepared upload"))?;
        let sending = self.uploads.upload(upload.as_ref(), put, || {
            self.policy.admit_upload(input.path())
        });
        self.workspace()
            .stage(
                input,
                sending,
                |proof| Staged::Ready(upload.ready(&file.request, proof)),
                || self.release(file),
            )
            .await
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> QueueIo
    for Drain<'_, H, R, T>
{
    fn interrupted(&self) -> Result<bool, H::Error> {
        self.policy.check_push()?;
        Ok(self.host.interrupted()
            || self
                .generation
                .is_some_and(|run| self.policy.should_yield(run)))
    }
    fn memory_waiting(&self) -> Result<bool, H::Error> {
        Ok(self.host.uploads().retry_cache().budget().pending() != 0)
    }
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, H::Error> {
        self.session.store.marked(ids).await
    }
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, Item<H>)>, H::Error> {
        self.host
            .store()
            .pending_mutation(id)
            .await?
            .map(File::candidate)
            .transpose()
    }
    async fn page(
        &self,
        ids: Vec<String>,
        limit: usize,
    ) -> Result<Vec<(Candidate, Item<H>)>, H::Error> {
        let limit = u32::try_from(limit).unwrap_or(u32::MAX);
        let rows = self.host.store().pending_page(limit, ids).await?;
        rows.into_iter().map(File::candidate).collect()
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        self.host.delay(ms)
    }
    async fn still_pending(&self, file: &Item<H>) -> Result<bool, H::Error> {
        Ok(self
            .workspace()
            .store
            .current(file.input()?.request().key())
            .await?
            .is_some())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), H::Error> {
        self.policy.check_push()?;
        crate::execution::effects::checkpoint(
            self.session.state.trace(),
            true,
            self.session.store.checkpoint(cursor),
        )
        .await
    }
    fn stalled(&self) -> H::Error {
        self.host.stalled()
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> Commit
    for Drain<'_, H, R, T>
{
    type Verification = Dispatch;
    fn trace(&self) -> Option<&sync_trace::Scope> {
        let scope = self.session.state.trace();
        scope.enabled().then_some(scope)
    }
    async fn verify(
        &self,
        files: &[Submission<'_, Self>],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), H::Error> {
        // Start every checkpoint together and drain them all before returning
        // the first error in manifest order.
        let uploads = self.host.uploads();
        let starts = files
            .iter()
            .filter_map(|submission| submission.file.upload())
            .map(|upload| async move { uploads.begin(&upload.transfer, "commit").await });
        for result in futures_util::future::join_all(starts).await {
            result?;
        }
        let inputs = files
            .iter()
            .map(|submission| submission.file.input())
            .collect::<Result<Vec<_>, _>>()?;
        let (mut checks, mut dispatch) = self.workspace().verify(&inputs).await?;
        let mut ready = Vec::new();
        for (input, check) in inputs.iter().zip(&mut checks) {
            if check.is_some() {
                continue;
            }
            self.policy.admit_upload(input.path())?;
            ready.push((input.key(), check));
        }
        dispatch
            .prepare_v2(
                &self.session.state,
                self.host.owners(),
                self.host.store(),
                ready,
            )
            .await?;
        Ok((checks, dispatch))
    }
    async fn send(
        &self,
        files: &[Submission<'_, Self>],
        dispatch: Dispatch,
    ) -> Result<Vec<crate::execution::publication::Reply>, H::Error> {
        let mutations: Vec<_> = files
            .iter()
            .map(|submission| {
                submission
                    .publication
                    .wire(&submission.file.encrypted_metadata)
            })
            .collect();
        let payload = self.host.encode_v2(&mutations)?;
        // Encoding can call back into the host. Validate both the operation and
        // the watched paths immediately before handing the request to transport.
        self.policy.check_push()?;
        let replies = dispatch
            .send(self.workspace().owners, async || {
                use sync_trace::evidence::legacy::{Legacy, Receipt};
                let note = |event| {
                    if let Some(scope) = self.trace() {
                        for submission in files {
                            record(scope, submission.publication, event);
                        }
                    }
                };
                note(Legacy::Dispatched);
                self.host
                    .send(SocketRequest::V2(V2Request::CommitMany), payload)
                    .await
                    .inspect_err(|_| note(Legacy::Reply(Receipt::Unknown)))
            })
            .await?;
        // A rule change cannot undo a server commit. Record accepted revisions
        // on the original attachment, but never use a reply after reattachment.
        self.policy.check_attachment()?;
        Ok(replies)
    }
    fn forget(&self, id: &str) -> Result<(), H::Error> {
        self.uploads.forget(&self.session.vault, id);
        self.host.uploads().retry_cache().forget(id);
        Ok(())
    }
    fn end_transfer(&self, file: &Item<H>, accepted: bool) -> Result<(), H::Error> {
        if let Some(upload) = file.upload() {
            self.host
                .uploads()
                .end(&upload.transfer, "commit", accepted)?;
        }
        Ok(())
    }
    fn completed(&self, file: &Item<H>, revision: u64) -> Result<(), H::Error> {
        self.policy.check_attachment()?;
        self.host
            .event(file.op(), file.path(), FileSyncCompleted { revision })
    }
    async fn persist(&self, accepted: &[(Item<H>, u64)]) -> Result<(), H::Error> {
        let workspace = self.workspace();
        let mut rows = Vec::with_capacity(accepted.len());
        let mut blobs = Vec::with_capacity(accepted.len());
        for (file, revision) in accepted {
            let now = workspace.writer.now();
            let input = file.input()?;
            rows.push(input.acknowledgement(*revision, now as u64));
            blobs.push(
                match (
                    file.upload().and_then(|u| u.ciphertext()),
                    input.blob_id(),
                    input.hash(),
                ) {
                    (Some(bytes), Some(blob), Some(hash)) => Some(sync_vault_store::RemoteBlob {
                        blob_id: blob.into(),
                        hash: hash.into(),
                        entry_id: input.entry_id().into(),
                        bytes,
                        cached_at: now,
                    }),
                    _ => None,
                },
            );
        }
        let store = BatchStore {
            check_store: &|| self.policy.check_attachment(),
            tables: workspace.store,
            blobs: blobs.into(),
        };
        acceptance::apply_accepted(
            workspace.state,
            workspace.owners,
            &store,
            &Metadata(self.host.uploads()),
            &rows,
        )
        .await
        .map_err(|error| match error {
            ApplyError::Dependency(e) => e,
            ApplyError::Invalid(m) => Self::invalid(m),
            ApplyError::SnapshotConflict => {
                Self::invalid("Accepted push batch changed while applying; retry limit exceeded.")
            }
        })
    }
    async fn repair(
        &self,
        file: &Item<H>,
        error: &crate::execution::publication::ServerRejection,
        action: commit::Action,
    ) -> Result<bool, H::Error> {
        self.workspace().repair(file.input()?, error, action).await
    }
    async fn progress(&self, snapshot: crate::Progress) -> Result<(), H::Error> {
        self.policy.check_attachment()?;
        (self.report)(snapshot)
    }
}

struct Metadata<'a, U>(&'a U);
impl<U: payload::Host> MetadataCrypto for Metadata<'_, U> {
    type Error = U::Error;
    async fn rebind(
        &self,
        envelope: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> Result<String, U::Error> {
        self.0
            .cipher()
            .rebind_metadata(envelope, &from.context(), &to.context())
            .await
            .map_err(|error| error.into_host(U::invalid))
    }
}
