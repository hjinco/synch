//! Write journals on JavaScript primitives. Rust decides and carries out each
//! recovery step. File bytes stay in `Uint8Array`s.

use crate::platform::*;
use js_sys::{Error, Promise};
use sync_content::crypto::Cipher;
use sync_resources::memory::Hold;
use sync_rules::LocalTime;
use sync_runtime::{
    execution::coordinator::Check,
    recovery::{
        PathKind,
        host::{
            BlobIo, Conflict, EntryWrites, FileIo, Host, Intent, JournalIo, Stored, WriteGuard,
        },
    },
};
use sync_vault_store::{Op, read};
use wasm_bindgen::prelude::*;

use crate::{
    crypto::{self, JsBytes},
    local::{decode, encode},
    store::Store,
};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = VaultFiles,
        extends = Primitives,
        extends = Files,
        extends = crate::crypto::KeySource
    )]
    #[derive(Clone)]
    pub type RecoveryHost;
    #[wasm_bindgen(method, catch)]
    fn kind(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn folder(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name = createsAtomically)]
    fn creates_atomically(this: &RecoveryHost) -> bool;
    #[wasm_bindgen(method, catch, js_name = replaceAttachment)]
    fn replace_attachment(
        this: &RecoveryHost,
        operation: &str,
        path: &str,
        expected: &str,
        target: &str,
        bytes: &js_sys::Uint8Array,
        source_limit: Option<u32>,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = finishReplacement)]
    fn finish_replacement(
        this: &RecoveryHost,
        operation: &str,
        limit: Option<u32>,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = discardStaged)]
    fn discard_staged(this: &RecoveryHost, operation: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = interruptedWriteSize)]
    async fn interrupted_write_size(this: &RecoveryHost) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = restoreFiles)]
    fn restore_files(this: &RecoveryHost, limit: Option<u32>) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=splitJournal)]
    fn split_journal(this: &RecoveryHost, record: JsValue) -> Result<JsValue, JsValue>;

    type JournalTable;
    #[wasm_bindgen(method, getter, catch, js_name=fileWriteJournal)]
    fn journals(this: &Store) -> Result<JournalTable, JsValue>;
    #[wasm_bindgen(method, catch, js_name=listEntryIds)]
    async fn ids(this: &JournalTable) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn get(this: &JournalTable, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn put(this: &JournalTable, intent: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remove(this: &JournalTable, id: &str) -> Result<(), JsValue>;

    #[wasm_bindgen(method, catch)]
    pub(crate) fn conflict(this: &RecoveryHost, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    pub(crate) fn changed(this: &RecoveryHost, paths: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, js_name = isChanged)]
    pub(crate) fn is_changed(this: &RecoveryHost, error: &JsValue) -> bool;

}

impl Store {
    pub(crate) async fn journal_ids(&self) -> Result<Vec<String>, JsValue> {
        decode(self.journals()?.ids().await?)
    }

    pub(crate) async fn remove_journal(&self, id: &str) -> Result<(), JsValue> {
        self.journals()?.remove(id).await
    }
}

fn optional(value: JsValue) -> Result<Option<JsBytes>, JsValue> {
    if value.is_null() || value.is_undefined() {
        Ok(None)
    } else {
        bytes(value).map(Some)
    }
}

/// One recovery host with its cipher and tables resolved.
pub struct RecoveryContext<'a> {
    policy: &'a crate::rules::Policy,
    check: Check<'a, JsValue>,
    tables: &'a Store,
}
pub type JsRecovery<'a> = Platform<RecoveryHost, RecoveryContext<'a>>;

impl<'a> JsRecovery<'a> {
    pub(crate) fn new(
        js: RecoveryHost,
        store: &'a Store,
        policy: &'a crate::rules::Policy,
        check: Check<'a, JsValue>,
    ) -> Result<Self, JsValue> {
        Ok(Self {
            cipher: crate::crypto::open_cipher(&js)?,
            context: RecoveryContext {
                policy,
                check,
                tables: store,
            },
            js,
        })
    }
}

impl WriteGuard<JsValue> for JsRecovery<'_> {
    fn write_check(&self) -> Check<'_, JsValue> {
        self.context.check
    }

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}

impl EntryWrites<JsValue> for JsRecovery<'_> {
    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.context.tables.run(op).await.map(drop)
    }
}

impl JournalIo<JsValue, JsBytes> for JsRecovery<'_> {
    async fn journal_ids(&self) -> Result<Vec<String>, JsValue> {
        self.context.tables.journal_ids().await
    }
    async fn journal(&self, id: &str) -> Result<Option<Stored<JsBytes>>, JsValue> {
        let stored = self.context.tables.journals()?.get(id).await?;
        if stored.is_null() || stored.is_undefined() {
            return Ok(None);
        }
        let stored = self.js.split_journal(stored)?;
        let intent: Intent = decode(get(&stored, "intent")?)?;
        Ok(Some(Stored {
            intent,
            source: optional(get(&stored, "source")?)?,
            target: optional(get(&stored, "target")?)?,
        }))
    }
    async fn put_journal(&self, journal: &Stored<JsBytes>) -> Result<(), JsValue> {
        // Only mutate the freshly encoded metadata. Ciphertext stays in JS buffers.
        let intent = encode(&journal.intent)?;
        for (field, bytes) in [("source", &journal.source), ("target", &journal.target)] {
            if let Some(bytes) = bytes {
                let blob = get(&intent, field)?;
                if !js_sys::Reflect::set(&blob, &"ciphertext".into(), &bytes.0)? {
                    return Err(Error::new("Cannot attach journal ciphertext").into());
                }
            }
        }
        wait_held(self.context.tables.journals()?.put(intent), Hold::current())
            .await
            .map(drop)
    }
    async fn remove_journal(&self, id: &str) -> Result<(), JsValue> {
        self.context.tables.remove_journal(id).await
    }
}

impl FileIo for JsRecovery<'_> {
    fn changed(&self, paths: Vec<String>) -> JsValue {
        self.js.changed(paths)
    }
    fn is_changed(&self, error: &JsValue) -> bool {
        self.js.is_changed(error)
    }
    fn local_time(&self, timestamp: f64) -> Result<LocalTime, JsValue> {
        crate::rules::local_time(timestamp)
    }
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, JsValue> {
        decode(wait(self.js.kind(path)).await?)
    }
    async fn folder(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.folder(path)).await?.is_truthy())
    }
    async fn write_if_absent(
        &self,
        path: &str,
        bytes: &JsBytes,
        operation: &str,
    ) -> Result<bool, JsValue> {
        sync_vault_io::create(
            &Primitives::writer(self.js.as_ref()),
            path,
            bytes,
            operation,
        )
        .await
    }
    fn creates_atomically(&self) -> bool {
        self.js.creates_atomically()
    }
    async fn replace_attachment(
        &self,
        operation: &str,
        path: &str,
        expected: &str,
        target: &str,
        content: &sync_content::blob::VerifiedContent<JsBytes>,
        reservation: &Self::Reservation,
    ) -> Result<bool, JsValue> {
        // Capture and publication run inside this grant. A queued edit can
        // grow even between the last engine hash and the adapter's rename.
        let (limit, hold) = if self.js.uses_snapshot() {
            let size = sync_vault_io::VaultContent::size(self, path).await?;
            let source = u32::try_from(crate::local::byte_count(size)?)
                .map_err(|_| self.changed(vec![path.into()]))?;
            let peak = source.max(content.bytes().0.length());
            let hold = reservation
                .hold(2 * u64::from(peak))
                .map_err(|_| self.changed(vec![path.into()]))?;
            (Some(source), hold)
        } else {
            (None, Hold::current())
        };
        self.for_write()?;
        sync_vault_io::writable(&Primitives::writer(self.js.as_ref()), path)?;
        let task = self.js.replace_attachment(
            operation,
            path,
            expected,
            target,
            &content.bytes().0,
            limit,
        );
        boolean(wait_held(task, hold).await?)
    }
    async fn finish_replacement(&self, operation: &str, limit: Option<u32>) -> Result<(), JsValue> {
        wait_held(
            self.js.finish_replacement(operation, limit),
            Hold::current(),
        )
        .await
        .map(drop)
    }
    async fn replace_if_unchanged(
        &self,
        path: &str,
        expected: &JsBytes,
        bytes: &JsBytes,
    ) -> Result<bool, JsValue> {
        sync_vault_io::replace(
            &Primitives::writer(self.js.as_ref()),
            path,
            sync_vault_io::Expected::Bytes(expected),
            bytes,
        )
        .await
    }
    async fn write(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        sync_vault_io::write(&Primitives::writer(self.js.as_ref()), path, bytes).await
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), JsValue> {
        sync_vault_io::rename(&Primitives::writer(self.js.as_ref()), from, to).await
    }
    async fn discard_staged(&self, operation: &str) -> Result<(), JsValue> {
        wait(self.js.discard_staged(operation)).await.map(drop)
    }
    async fn restore_files(&self) -> Result<(), JsValue> {
        let size = self.js.interrupted_write_size().await?;
        if size.is_null() {
            return Ok(());
        }
        if size.is_undefined() {
            return wait(self.for_write()?.js.restore_files(None))
                .await
                .map(drop);
        }
        let invalid = || Error::new("Invalid recovery size");
        let n = crate::local::byte_count(size.as_f64().ok_or_else(invalid)?)?;
        let limit = u32::try_from(n).map_err(|_| invalid())?;
        // The adapter compares prefix digests sequentially, retaining at
        // most one file and its bridge copy across each host read.
        let grant = self
            .context
            .policy
            .host
            .live
            .budget
            .request_whole_file(2 * n, sync_resources::memory::Purpose::Other)
            .await?;
        let hold = grant.hold(2 * n)?;
        wait_held(self.for_write()?.js.restore_files(Some(limit)), hold)
            .await
            .map(drop)
    }
    fn conflict(&self, event: &Conflict<'_>) -> Result<(), JsValue> {
        self.js.conflict(encode(event)?)
    }
    fn uuid(&self) -> Result<String, JsValue> {
        Primitives::uuid(self.js.as_ref())
    }
    fn now(&self) -> f64 {
        Primitives::now(self.js.as_ref())
    }
}

impl BlobIo for JsRecovery<'_> {
    type Crypto = crypto::CryptoHost;

    fn cipher(&self) -> &Cipher<crypto::CryptoHost> {
        self.cipher.inner()
    }
    async fn cached(&self, blob_id: &str) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        self.context.tables.cached_blob(blob_id).await
    }
    async fn cache(
        &self,
        blob_id: &str,
        hash: &str,
        bytes: &JsBytes,
        entry_id: &str,
    ) -> Result<(), JsValue> {
        self.context
            .tables
            .cache_blob(blob_id, hash, entry_id, bytes, self.now())
            .await
    }
}

impl Host for JsRecovery<'_> {
    async fn reserve_exclusive(&self) -> Result<Self::Reservation, JsValue> {
        self.context.policy.host.live.budget.request_replay().await
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        Ok(self.context.policy.excludes_recovery(path).await?
            || Primitives::hidden(self.js.as_ref(), path).await?)
    }
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>, JsValue> {
        self.context.tables.local_at(path).await
    }
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, JsValue> {
        self.context.tables.query(query).await
    }
    fn queued(&self) -> Result<(), JsValue> {
        self.context.policy.host.notify_local()
    }
}

impl sync_runtime::session::JournalSource<crate::session::Run> for RecoveryHost {
    type Store = Store;
    fn owners(
        host: &crate::session::Run,
        store: &Store,
    ) -> impl sync_runtime::execution::coordinator::Store<Error = JsValue> {
        host.io.owners(store)
    }
    fn open<'a>(
        self,
        store: &'a Store,
        policy: &'a crate::rules::Policy,
        check: Check<'a, JsValue>,
    ) -> Result<impl Host<Error = JsValue> + 'a, JsValue> {
        JsRecovery::new(self, store, policy, check)
    }
}
