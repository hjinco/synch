//! Shared push drain. Hosts supply storage, transport, timers and notifications.
use super::{
    Candidate,
    acceptance::{self, Acknowledgement, ApplyError},
    commit,
    payload::{self, Host as _, Upload as Content},
    ports::{MetadataContext, MetadataCrypto},
    prepare,
    service::*,
    storage::{Backend, BatchStore},
    workspace::*,
};
use crate::{
    FileStatus::{self, *},
    SessionStore,
};
use crate::{local::Stat, mutation::Writer, store::Query};
use serde_json::Value;
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_platform::Content as _;

/// Before sending, validate both the attachment and live selection. After
/// a server commit, persist the reply even if the selection has changed.
pub(crate) trait Policy<E>: FilePolicy<E> {
    fn should_yield(&self, generation: u64) -> bool;
    fn check_attachment(&self) -> Result<(), E>;
    fn admit_upload(&self, path: &str) -> Result<(), E>;
}

pub(crate) struct Batch<'a, E> {
    pub limit: u64,
    pub report: &'a dyn Fn(crate::Progress) -> Result<(), E>,
    pub priority: Vec<String>,
    pub workers: Option<usize>,
    pub generation: Option<u64>,
}

pub(crate) struct Session<'a, T> {
    pub state: crate::coordinator::Coordinator,
    pub store: T,
    pub vault: String,
    pub uploads: &'a super::uploads::Uploads,
}
struct Drain<'a, H: Host, R, T> {
    session: Session<'a, T>,
    limit: u64,
    report: &'a dyn Fn(crate::Progress) -> Result<(), H::Error>,
    generation: Option<u64>,
    policy: R,
    host: H,
    changes: super::blocked::Changes,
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
            limit: self.limit,
        }
    }
}
pub(crate) async fn drain<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>>(
    host: H,
    cursor: u64,
    batch: Batch<'_, H::Error>,
    session: Session<'_, T>,
    policy: R,
) -> Result<PushResult, H::Error> {
    policy.check_push()?;
    let service = PushService::new(cursor, batch.priority, batch.workers);
    let io = Drain {
        session,
        limit: batch.limit,
        report: batch.report,
        generation: batch.generation,
        policy,
        host,
        changes: Default::default(),
    };
    let result = service.push_pending(&io).await;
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
type Item<H> = Rc<File<<H as Host>::Uploads>>;
type Transfer<H> = <<H as Host>::Uploads as sync_platform::Content>::Transfer;

/// Platform resources for one push. File buffers stay in the host byte type.
#[allow(async_fn_in_trait)]
pub trait Host: Sized {
    type Error;
    type Payload;
    type Uploads: payload::Host<Error = Self::Error> + Clone;
    type Store: Backend<Error = Self::Error, Bytes = <Self::Uploads as sync_platform::Content>::Bytes>;
    type Owners: crate::coordinator::Store<Error = Self::Error>;
    type Files: Files<Error = Self::Error>;
    type Writer: Writer<Error = Self::Error>;
    fn writer(&self) -> &Self::Writer;
    fn owners(&self) -> &Self::Owners;
    fn store(&self) -> &Self::Store;
    fn files(&self) -> &Self::Files;

    fn uploads(&self) -> &Self::Uploads;

    fn check_hidden(&self) -> bool;
    async fn stat(&self, path: &str) -> Result<Option<Stat>, Self::Error>;
    async fn file_size(&self, path: &str) -> Result<Option<f64>, Self::Error>;
    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Transfer<Self>, Self::Error>;
    fn event(
        &self,
        operation: &Value,
        path: &str,
        status: FileStatus<'_>,
    ) -> Result<(), Self::Error>;
    fn notify_blocked(&self) -> Result<(), Self::Error>;
    fn interrupted(&self) -> bool {
        false
    }

    fn delay(&self, ms: u32) -> futures_util::future::LocalBoxFuture<'_, ()>;
    async fn reconcile(&self) -> Result<(), Self::Error>;

    fn stalled(&self) -> Self::Error;
    fn encode(&self, rows: Vec<Value>) -> Result<Self::Payload, Self::Error>;
    async fn send(&self, payload: Self::Payload) -> Result<Vec<commit::Reply>, Self::Error>;
}
struct File<U: payload::Host> {
    /// The stored mutation. The commit payload copies its exact values.
    row: Value,
    input: OnceCell<prepare::Input>,
    /// The plaintext size known before reading, from a stat or the entry.
    plaintext_bytes: RefCell<Option<f64>>,
    upload: RefCell<Option<Rc<Content<U>>>>,
}
impl<U: payload::Host> File<U> {
    fn decode<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, U::Error> {
        T::deserialize(v).map_err(|_| U::invalid("Invalid push entry data"))
    }
    fn candidate(row: Value) -> Result<(Candidate, Rc<Self>), U::Error> {
        let entry_id = Self::decode(&row["entryId"])?;
        let blocked = row["status"].as_str() == Some("blocked");
        Ok((
            Candidate { entry_id, blocked },
            Rc::new(Self {
                row,
                input: OnceCell::new(),
                plaintext_bytes: RefCell::default(),
                upload: RefCell::default(),
            }),
        ))
    }

    fn input(&self) -> Result<&prepare::Input, U::Error> {
        self.input
            .get()
            .ok_or_else(|| U::invalid("Missing authenticated push metadata"))
    }

    pub fn op(&self) -> &Value {
        &self.row["op"]
    }
    /// Diagnostics name the file only after its metadata is authenticated.
    pub fn path(&self) -> &str {
        self.input
            .get()
            .map_or("<unavailable>", |input| input.path())
    }

    fn upload(&self) -> Option<Rc<Content<U>>> {
        self.upload.borrow().clone()
    }

    fn payload(&self) -> Value {
        let mut payload = serde_json::Map::new();
        for key in [
            "mutationId",
            "entryId",
            "op",
            "baseRevision",
            "blobId",
            "encryptedMetadata",
        ] {
            payload.insert(
                key.into(),
                self.row.get(key).cloned().unwrap_or(Value::Null),
            );
        }
        Value::Object(payload)
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> Upload
    for Drain<'_, H, R, T>
{
    type File = Item<H>;
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::Uploads::invalid(message)
    }
    async fn authenticate(&self, file: &Item<H>) -> Result<(), H::Error> {
        let pending: crate::mutation::Pending = File::<H::Uploads>::decode(&file.row)?;
        let context = pending
            .context()
            .ok_or_else(|| Self::invalid("Invalid pending revision"))?;
        let metadata = self
            .host
            .uploads()
            .cipher()
            .decrypt_metadata(&pending.encrypted_metadata, &context)
            .await
            .map_err(crypto_error::<H::Uploads>)?;
        let input = prepare::Input::new(
            File::<H::Uploads>::decode(&file.row)?,
            metadata.path,
            metadata.hash,
        );
        file.input
            .set(input)
            .map_err(|_| Self::invalid("Push file opened twice"))
    }
    fn mutation_id(&self, file: &Item<H>) -> Result<String, H::Error> {
        File::<H::Uploads>::decode(&file.row["mutationId"])
    }
    async fn open(&self, file: &Item<H>) -> Result<Open, H::Error> {
        self.host.event(file.op(), file.path(), FileSyncStarted)?;
        self.workspace()
            .open(file.input()?, self.host.check_hidden())
            .await
    }
    async fn size(&self, file: &Item<H>) -> Result<Option<u64>, H::Error> {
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
        *file.plaintext_bytes.borrow_mut() = plaintext;
        let Some(stat) = stat else {
            return Ok(None);
        };
        let stored = payload::sizes(stat.size).stored_bytes;
        self.workspace().oversized(input, stat, stored).await
    }
    async fn block(&self, file: &Item<H>, bytes: Option<u64>) -> Result<(), H::Error> {
        if self
            .workspace()
            .block(file.input()?.request(), bytes)
            .await?
        {
            self.changes.record();
        }
        Ok(())
    }
    async fn stage(&self, file: &Item<H>, reuse: bool, retain: bool) -> Result<Staged, H::Error> {
        let input = file.input()?;
        let missing = || Self::invalid("Missing upload identity");
        let blob = input.blob_id().ok_or_else(missing)?;
        let hash = input.hash().ok_or_else(missing)?;
        let metadata: String = File::<H::Uploads>::decode(&file.row["encryptedMetadata"])?;
        let plaintext_bytes = *file.plaintext_bytes.borrow();
        let transfer = self.host.transfer(input.path(), plaintext_bytes)?;
        let request = payload::Request {
            path: input.path(),
            blob_id: blob,
            hash,
            metadata: &metadata,
            plaintext_bytes,
            limit: self.workspace().limit,
        };
        let upload =
            Rc::new(Content::reserve(self.host.uploads().clone(), request, transfer).await?);
        *file.upload.borrow_mut() = Some(upload.clone());
        let staged = self.session.uploads.stage_checked(
            upload.as_ref(),
            &self.session.vault,
            blob,
            reuse,
            retain,
            || self.policy.admit_upload(input.path()),
        );
        let outcome = self
            .workspace()
            .stage(input, staged, || self.release(file))
            .await?;
        if matches!(outcome, Staged::Blocked) {
            self.changes.record();
        }
        Ok(outcome)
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
        let row: Option<Value> = self
            .workspace()
            .store
            .query(Query::Dirty(id.into()))
            .await?;
        row.map(File::candidate).transpose()
    }
    async fn page(
        &self,
        ids: Vec<String>,
        limit: usize,
    ) -> Result<Vec<(Candidate, Item<H>)>, H::Error> {
        let limit = Some(u32::try_from(limit).unwrap_or(u32::MAX));
        let rows: Vec<Value> = self
            .workspace()
            .store
            .query(Query::Pending {
                limit,
                exclude: ids,
            })
            .await?;
        rows.into_iter().map(File::candidate).collect()
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        self.host.delay(ms)
    }
    async fn reconcile(&self) -> Result<(), H::Error> {
        self.policy.check_push()?;
        self.host.reconcile().await
    }
    async fn still_pending(&self, file: &Item<H>) -> Result<bool, H::Error> {
        Ok(self
            .workspace()
            .store
            .current(file.input()?.request())
            .await?
            .is_some())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), H::Error> {
        self.policy.check_push()?;
        self.session.store.checkpoint(cursor).await
    }
    fn stalled(&self) -> H::Error {
        self.host.stalled()
    }
}

impl<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>> Commit
    for Drain<'_, H, R, T>
{
    type Verification = Dispatch;
    async fn verify(
        &self,
        files: &[Item<H>],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), H::Error> {
        // Start every checkpoint together and drain them all before returning
        // the first error in manifest order.
        let uploads = self.host.uploads();
        let starts = files
            .iter()
            .filter_map(|file| file.upload())
            .map(|upload| async move { uploads.begin(&upload.transfer, "commit").await });
        for result in futures_util::future::join_all(starts).await {
            result?;
        }
        let inputs = files
            .iter()
            .map(|f| f.input())
            .collect::<Result<Vec<_>, _>>()?;
        self.workspace().verify(&inputs).await
    }
    async fn send(
        &self,
        files: &[Item<H>],
        dispatch: Dispatch,
    ) -> Result<Vec<commit::Reply>, H::Error> {
        for file in files {
            self.policy.admit_upload(file.input()?.path())?;
        }
        let payload = self
            .host
            .encode(files.iter().map(|f| f.payload()).collect())?;
        // Encoding can call back into the host. Validate both the operation and
        // the watched paths immediately before handing the request to transport.
        self.policy.check_push()?;
        let replies = dispatch
            .send(self.workspace().owners, async || {
                self.host.send(payload).await
            })
            .await?;
        // A rule change cannot undo a server commit. Record accepted revisions
        // on the original attachment, but never use a reply after reattachment.
        self.policy.check_attachment()?;
        Ok(replies)
    }
    fn forget(&self, id: &str) -> Result<(), H::Error> {
        self.session.uploads.forget(&self.session.vault, id);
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
            rows.push(Acknowledgement::new(input, *revision, now as u64));
            blobs.push(
                match (
                    file.upload().and_then(|u| u.ciphertext()),
                    input.blob_id(),
                    input.hash(),
                ) {
                    (Some(bytes), Some(blob), Some(hash)) => Some(crate::store::RemoteBlob {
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
        error: &commit::ServerRejection,
        action: commit::Action,
    ) -> Result<bool, H::Error> {
        self.workspace().repair(file.input()?, error, action).await
    }
    async fn progress(&self, snapshot: crate::Progress) -> Result<(), H::Error> {
        self.policy.check_attachment()?;
        (self.report)(snapshot)
    }
}

fn crypto_error<U: payload::Host>(error: crate::crypto::Error<U::Error>) -> U::Error {
    match error {
        crate::crypto::Error::Host(e) => e,
        crate::crypto::Error::Format(m) => U::invalid(&m),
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
            .map_err(crypto_error::<U>)
    }
}
