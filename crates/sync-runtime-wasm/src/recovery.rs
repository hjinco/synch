//! Write journals on JavaScript primitives. Rust decides and carries out each
//! recovery step. File bytes stay in `Uint8Array`s.

use js_sys::{Error, Object, Promise, Reflect, Uint8Array};
use serde::de::DeserializeOwned;
use sync_runtime::{
    crypto::Cipher,
    recovery::{
        PathKind,
        host::{Conflict, Host, Intent, Stored},
    },
    rules::LocalTime,
    store::{Op, Query},
};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

use crate::{
    crypto::{self, JsBytes, SyncCipher},
    local::{decode, encode},
    store::Tables,
};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./recovery-ports').RecoveryHost")]
    #[derive(Clone)]
    pub type RecoveryHost;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &RecoveryHost) -> Result<SyncCipher, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &RecoveryHost) -> Tables;
    #[wasm_bindgen(method, catch, js_name = reserveExclusive)]
    fn reserve_exclusive(this: &RecoveryHost) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn kind(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn folder(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn exists(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn size(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn read(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashFile)]
    fn hash_file(
        this: &RecoveryHost,
        path: &str,
        size: f64,
        reservation: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn hash(this: &RecoveryHost, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = sealFile)]
    fn seal_file(
        this: &RecoveryHost,
        path: &str,
        size: f64,
        blob_id: &str,
        reservation: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeIfAbsent)]
    fn write_if_absent(
        this: &RecoveryHost,
        path: &str,
        bytes: &Uint8Array,
        operation: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name = createsAtomically)]
    fn creates_atomically(this: &RecoveryHost) -> bool;
    #[wasm_bindgen(method, catch, js_name = replaceIfUnchanged)]
    fn replace_if_unchanged(
        this: &RecoveryHost,
        path: &str,
        expected: &Uint8Array,
        bytes: &Uint8Array,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn write(this: &RecoveryHost, path: &str, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn rename(this: &RecoveryHost, from: &str, to: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = discardStaged)]
    fn discard_staged(this: &RecoveryHost, operation: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = restoreFiles)]
    fn restore_files(this: &RecoveryHost) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn excluded(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn comparable(this: &RecoveryHost, text: &Uint8Array, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch, js_name = journalIds)]
    fn journal_ids(this: &RecoveryHost) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn journal(this: &RecoveryHost, id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = putJournal)]
    fn put_journal(
        this: &RecoveryHost,
        intent: JsValue,
        source: &JsValue,
        target: &JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = removeJournal)]
    fn remove_journal(this: &RecoveryHost, id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cached(this: &RecoveryHost, blob_id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cache(this: &RecoveryHost, blob: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn conflict(this: &RecoveryHost, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn queued(this: &RecoveryHost) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &RecoveryHost) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &RecoveryHost) -> f64;
    #[wasm_bindgen(method)]
    fn changed(this: &RecoveryHost, paths: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, js_name = isChanged)]
    fn is_changed(this: &RecoveryHost, error: &JsValue) -> bool;

    type Reservation;
    #[wasm_bindgen(method, catch)]
    fn retain(this: &Reservation, bytes: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn release(this: &Reservation);

    type Transfer;
    #[wasm_bindgen(method, catch)]
    fn start(this: &Transfer, stage: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method)]
    fn end(this: &Transfer, stage: &str, ok: bool);
}

async fn wait(promise: Result<Promise, JsValue>) -> Result<JsValue, JsValue> {
    JsFuture::from(promise?).await
}

fn bytes(value: JsValue) -> Result<JsBytes, JsValue> {
    value
        .dyn_into::<Uint8Array>()
        .map(JsBytes)
        .map_err(|_| Error::new("Expected file bytes").into())
}

fn optional(value: JsValue) -> Result<Option<JsBytes>, JsValue> {
    if value.is_null() || value.is_undefined() {
        Ok(None)
    } else {
        bytes(value).map(Some)
    }
}

fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

fn string(value: JsValue, what: &str) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new(&format!("Expected {what}")).into())
}

/// One recovery host with its cipher and tables resolved.
pub struct JsRecovery {
    js: RecoveryHost,
    cipher: SyncCipher,
    tables: Tables,
}

impl JsRecovery {
    pub fn new(js: RecoveryHost) -> Result<Self, JsValue> {
        Ok(Self {
            cipher: js.cipher()?,
            tables: js.tables(),
            js,
        })
    }
}

impl Host for JsRecovery {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Reservation = JsValue;
    type Transfer = JsValue;
    type Crypto = crypto::Host;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn changed(&self, paths: Vec<String>) -> JsValue {
        self.js.changed(paths)
    }
    fn is_changed(&self, error: &JsValue) -> bool {
        self.js.is_changed(error)
    }
    fn cipher(&self) -> &Cipher<crypto::Host> {
        self.cipher.inner()
    }
    fn local_time(&self, timestamp: f64) -> Result<LocalTime, JsValue> {
        crate::rules::local_time(timestamp)
    }
    async fn reserve_exclusive(&self) -> Result<JsValue, JsValue> {
        wait(self.js.reserve_exclusive()).await
    }
    fn retain(&self, reservation: &JsValue, bytes: f64) -> Result<(), JsValue> {
        reservation.unchecked_ref::<Reservation>().retain(bytes)
    }
    fn release(&self, reservation: &JsValue) {
        reservation.unchecked_ref::<Reservation>().release()
    }
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, JsValue> {
        decode(wait(self.js.kind(path)).await?)
    }
    async fn folder(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.folder(path)).await?.is_truthy())
    }
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.exists(path)).await?.is_truthy())
    }
    async fn size(&self, path: &str) -> Result<f64, JsValue> {
        wait(self.js.size(path))
            .await?
            .as_f64()
            .ok_or_else(|| Error::new("Expected a file size").into())
    }
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        bytes(wait(self.js.read(path)).await?)
    }
    async fn hash_file(
        &self,
        path: &str,
        size: f64,
        reservation: &JsValue,
    ) -> Result<String, JsValue> {
        string(
            wait(self.js.hash_file(path, size, reservation)).await?,
            "a file hash",
        )
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        let result = wait(self.js.hash(&input.0)).await?;
        Ok((
            string(get(&result, "hash")?, "a content hash")?,
            bytes(get(&result, "bytes")?)?,
        ))
    }
    async fn seal_file(
        &self,
        path: &str,
        size: f64,
        blob_id: &str,
        reservation: &JsValue,
    ) -> Result<Option<(String, JsBytes)>, JsValue> {
        let sealed = wait(self.js.seal_file(path, size, blob_id, reservation)).await?;
        if sealed.is_null() || sealed.is_undefined() {
            return Ok(None);
        }
        Ok(Some((
            string(get(&sealed, "hash")?, "a file hash")?,
            bytes(get(&sealed, "encryptedBytes")?)?,
        )))
    }
    async fn write_if_absent(
        &self,
        path: &str,
        bytes: &JsBytes,
        operation: &str,
    ) -> Result<bool, JsValue> {
        Ok(wait(self.js.write_if_absent(path, &bytes.0, operation))
            .await?
            .is_truthy())
    }
    fn creates_atomically(&self) -> bool {
        self.js.creates_atomically()
    }
    async fn replace_if_unchanged(
        &self,
        path: &str,
        expected: &JsBytes,
        bytes: &JsBytes,
    ) -> Result<bool, JsValue> {
        Ok(
            wait(self.js.replace_if_unchanged(path, &expected.0, &bytes.0))
                .await?
                .is_truthy(),
        )
    }
    async fn write(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        wait(self.js.write(path, &bytes.0)).await.map(drop)
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), JsValue> {
        wait(self.js.rename(from, to)).await.map(drop)
    }
    async fn discard_staged(&self, operation: &str) -> Result<(), JsValue> {
        wait(self.js.discard_staged(operation)).await.map(drop)
    }
    async fn restore_files(&self) -> Result<(), JsValue> {
        wait(self.js.restore_files()).await.map(drop)
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.excluded(path)).await?.is_truthy())
    }
    fn comparable(&self, text: &JsBytes, path: &str) -> Result<bool, JsValue> {
        self.js.comparable(&text.0, path)
    }
    async fn journal_ids(&self) -> Result<Vec<String>, JsValue> {
        decode(wait(self.js.journal_ids()).await?)
    }
    async fn journal(&self, id: &str) -> Result<Option<Stored<JsBytes>>, JsValue> {
        let stored = wait(self.js.journal(id)).await?;
        if stored.is_null() || stored.is_undefined() {
            return Ok(None);
        }
        let intent: Intent = decode(get(&stored, "intent")?)?;
        Ok(Some(Stored {
            intent,
            source: optional(get(&stored, "source")?)?,
            target: optional(get(&stored, "target")?)?,
        }))
    }
    async fn put_journal(&self, journal: &Stored<JsBytes>) -> Result<(), JsValue> {
        let ciphertext = |bytes: &Option<JsBytes>| {
            bytes
                .as_ref()
                .map_or(JsValue::UNDEFINED, |b| b.0.clone().into())
        };
        wait(self.js.put_journal(
            encode(&journal.intent)?,
            &ciphertext(&journal.source),
            &ciphertext(&journal.target),
        ))
        .await
        .map(drop)
    }
    async fn remove_journal(&self, id: &str) -> Result<(), JsValue> {
        wait(self.js.remove_journal(id)).await.map(drop)
    }
    async fn cached(&self, blob_id: &str) -> Result<Option<(Option<String>, JsBytes)>, JsValue> {
        let row = wait(self.js.cached(blob_id)).await?;
        if row.is_null() || row.is_undefined() {
            return Ok(None);
        }
        Ok(Some((
            get(&row, "hash")?.as_string(),
            bytes(get(&row, "encryptedBytes")?)?,
        )))
    }
    async fn cache(
        &self,
        blob_id: &str,
        hash: &str,
        bytes: &JsBytes,
        entry_id: &str,
    ) -> Result<(), JsValue> {
        let row = Object::new();
        let set = |key: &str, value: &JsValue| Reflect::set(&row, &key.into(), value);
        set("blobId", &blob_id.into())?;
        set("hash", &hash.into())?;
        set("encryptedBytes", &bytes.0)?;
        set("role", &"remote".into())?;
        set("refEntryId", &entry_id.into())?;
        set("cachedAt", &self.now().into())?;
        wait(self.js.cache(row.into())).await.map(drop)
    }
    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.tables.run(op).await.map(drop)
    }
    async fn query<T: DeserializeOwned>(&self, query: Query) -> Result<T, JsValue> {
        self.tables.query(query).await
    }
    async fn begin(&self, transfer: &JsValue, stage: &str) -> Result<(), JsValue> {
        if transfer.is_undefined() {
            return Ok(());
        }
        wait(transfer.unchecked_ref::<Transfer>().start(stage))
            .await
            .map(drop)
    }
    fn end(&self, transfer: &JsValue, stage: &str, ok: bool) {
        if !transfer.is_undefined() {
            transfer.unchecked_ref::<Transfer>().end(stage, ok)
        }
    }
    fn conflict(&self, event: &Conflict<'_>) -> Result<(), JsValue> {
        self.js.conflict(encode(event)?)
    }
    fn queued(&self) -> Result<(), JsValue> {
        self.js.queued()
    }
    fn uuid(&self) -> Result<String, JsValue> {
        self.js.uuid()
    }
    fn now(&self) -> f64 {
        self.js.now()
    }
}

mod journal {
    use js_sys::Promise;
    use sync_runtime::{
        coordinator::Coordinator,
        recovery::{host::Journals, recover},
    };
    use wasm_bindgen::prelude::*;
    use wasm_bindgen_futures::{JsFuture, future_to_promise};

    use super::{JsRecovery, RecoveryHost};

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(typescript_type = "import('./recovery-ports').Journal")]
        #[derive(Clone)]
        pub type Journal;
        #[wasm_bindgen(method, getter)]
        fn pending(this: &Journal) -> Option<Promise>;
        #[wasm_bindgen(method, setter)]
        fn set_pending(this: &Journal, value: Option<Promise>);
        #[wasm_bindgen(method, getter)]
        fn owners(this: &Journal) -> crate::coordinator::Io;
        #[wasm_bindgen(method, catch)]
        fn open(this: &Journal) -> Result<RecoveryHost, JsValue>;
    }

    impl Journal {
        fn start(&self, state: &Coordinator) -> Promise {
            if let Some(pending) = self.pending() {
                return pending;
            }
            // Publish before replay can reenter. Invalidation replaces the journal,
            // so an old failure can only clear its own store generation.
            let journal = self.clone();
            let state = state.clone();
            let pending = future_to_promise(async move {
                let result = async {
                    let journals = Journals::new(JsRecovery::new(journal.open()?)?);
                    recover(&state, &journal.owners(), &&journals).await
                }
                .await;
                if !matches!(result, Ok(true)) {
                    journal.set_pending(None);
                }
                result.map(|_| JsValue::UNDEFINED)
            });
            self.set_pending(Some(pending.clone()));
            pending
        }

        pub(crate) async fn run(&self, state: &Coordinator) -> Result<(), JsValue> {
            JsFuture::from(self.start(state)).await.map(drop)
        }
    }
}
pub(crate) use journal::Journal;
