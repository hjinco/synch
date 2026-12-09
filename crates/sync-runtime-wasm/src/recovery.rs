//! Write journals on JavaScript primitives. Rust decides and carries out each
//! recovery step. File bytes stay in `Uint8Array`s.

use crate::platform::*;
use js_sys::{Error, Promise, Uint8Array};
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
use wasm_bindgen::prelude::*;

use crate::{
    crypto::{self, JsBytes, SyncCipher},
    local::{decode, encode},
    store::Tables,
};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = VaultFiles, extends = Files, typescript_type = "import('./host/journal').RecoveryHost")]
    #[derive(Clone)]
    pub type RecoveryHost;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &RecoveryHost) -> Result<SyncCipher, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &RecoveryHost) -> Tables;
    #[wasm_bindgen(method, catch)]
    fn kind(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn folder(this: &RecoveryHost, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = sealFile)]
    fn seal_file(
        this: &RecoveryHost,
        path: &str,
        size: f64,
        blob_id: &str,
        native: &JsValue,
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

}

fn optional(value: JsValue) -> Result<Option<JsBytes>, JsValue> {
    if value.is_null() || value.is_undefined() {
        Ok(None)
    } else {
        bytes(value).map(Some)
    }
}

fn string(value: JsValue, what: &str) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new(&format!("Expected {what}")).into())
}

/// One recovery host with its cipher and tables resolved.
pub struct RecoveryContext {
    tables: Tables,
    budget: crate::memory::ByteBudget,
}
pub type JsRecovery = Platform<RecoveryHost, RecoveryContext>;

impl JsRecovery {
    pub fn new(js: RecoveryHost) -> Result<Self, JsValue> {
        Ok(Self {
            cipher: js.cipher()?,
            context: RecoveryContext {
                tables: js.tables(),
                budget: js.memory(),
            },
            js,
        })
    }
}

impl Host for JsRecovery {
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
    async fn reserve_exclusive(&self) -> Result<Self::Reservation, JsValue> {
        self.context.budget.exclusive().await
    }
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, JsValue> {
        decode(wait(self.js.kind(path)).await?)
    }
    async fn folder(&self, path: &str) -> Result<bool, JsValue> {
        Ok(wait(self.js.folder(path)).await?.is_truthy())
    }
    async fn seal_file(
        &self,
        path: &str,
        size: f64,
        blob_id: &str,
        reservation: &Self::Reservation,
    ) -> Result<Option<(String, JsBytes)>, JsValue> {
        let Some(native) = self.js.reader(size).await? else {
            return Ok(None);
        };
        reservation.retain(size * 2.0)?;
        let sealed = wait(self.js.seal_file(path, size, blob_id, &native)).await?;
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
        let row = crate::blob::remote_blob(blob_id, hash, entry_id, bytes, self.now())?;
        wait(self.js.cache(row)).await.map(drop)
    }
    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.context.tables.run(op).await.map(drop)
    }
    async fn query<T: DeserializeOwned>(&self, query: Query) -> Result<T, JsValue> {
        self.context.tables.query(query).await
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
        #[wasm_bindgen(typescript_type = "import('./host/journal').Journal")]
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
