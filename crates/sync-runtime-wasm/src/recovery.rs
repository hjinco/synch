use crate::local::{Io, decode, encode};
use sync_runtime::{mutation::Update, recovery::*};
use wasm_bindgen::prelude::*;

methods!(JournalWrite {
    journal_excluded => excluded(path: &str) -> bool;
    save_remote => saveRemote() -> ();
    save_update => saveUpdate(update: Update) -> ();
    installed(path: &str) -> ();
    notify() -> ();
    replace_disk => replaceDisk(path: &str) -> ();
}
    async fn backup(&self, path: &str) -> Result<(), JsValue> {
        self.backup_copy(path).await?.save().await.map(drop)
    }
);

methods!(DownloadIo {
    disk(path: &str) -> Option<String>;
    moved() -> bool;
    other_owner => otherOwner(path: &str) -> bool;
    displace(path: &str, restore: bool) -> ();
    create_disk => createDisk(path: &str) -> ();
    discard_stage => discardStage() -> ();
    cache() -> ();
    clear() -> ();
}
    async fn inspect(&self, path: &str, restore: bool, check: bool) -> Result<Repair, JsValue> {
        let data = self.download_bytes(path, restore).await?;
        if check && !partial(&data) {
            return Ok(Repair::IndependentEdit);
        }
        // Only auto-merge text is compared. The getter decodes it lazily.
        if sync_runtime::rules::auto_merge(path) && data.compare()? {
            Ok(Repair::CompareText)
        } else if data.desired() {
            Ok(Repair::Create)
        } else {
            Ok(Repair::Remove)
        }
    }
);

methods!(MergeIo {
    source(path: &str) -> Option<String>;
    mark_installed => markInstalled() -> ();
    commit_merge => commitMerge() -> ();
}
    async fn copy(&self) -> Result<bool, JsValue> {
        self.merge_copy().await?.save().await
    }
    async fn partial_merge(&self, check: bool) -> Result<bool, JsValue> {
        let data = self.merge_bytes(check).await?;
        Ok(partial(&data))
    }
);

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name=backupCopy)]
    async fn backup_copy(this: &Io, path: &str) -> Result<copy::Io, JsValue>;
    #[wasm_bindgen(method, catch, js_name=mergeCopy)]
    async fn merge_copy(this: &Io) -> Result<copy::Io, JsValue>;
}

mod copy {
    use super::{decode, encode};
    use sync_runtime::recovery::{CopyIo, PathKind, save_copy};
    use wasm_bindgen::prelude::*;
    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(typescript_type = "import('./recovery-ports').CopyTarget")]
        pub type Io;
        #[wasm_bindgen(method, getter)]
        fn path(this: &Io) -> String;
        #[wasm_bindgen(method, getter)]
        fn timestamp(this: &Io) -> f64;
        #[wasm_bindgen(method, getter)]
        fn hash(this: &Io) -> String;
        #[wasm_bindgen(method, catch, js_name=saved)]
        fn report(this: &Io, path: &str) -> Result<(), JsValue>;
    }
    methods!(CopyIo {
        kind(path: &str) -> Option<PathKind>;
        folder(path: &str) -> bool;
        file_hash => fileHash(path: &str) -> Option<String>;
        write_copy => write(path: &str) -> bool;
        discard_copy => discard() -> ();
    }
        type Error = JsValue;
        fn saved(&self, path: &str) -> Result<(), JsValue> {
            self.report(path)
        }
    );
    impl Io {
        pub(super) async fn save(&self) -> Result<bool, JsValue> {
            let at = crate::rules::local_time(self.timestamp())?;
            save_copy(self, &self.path(), at, &self.hash()).await
        }
    }
}

#[wasm_bindgen]
extern "C" {
    pub(crate) type Preservation;
    #[wasm_bindgen(method, getter)]
    fn io(this: &Preservation) -> Io;
    #[wasm_bindgen(method, getter)]
    fn base(this: &Preservation) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn path(this: &Preservation) -> String;
    #[wasm_bindgen(method, getter)]
    fn hash(this: &Preservation) -> String;
}

impl Preservation {
    pub(crate) async fn run(&self) -> Result<bool, JsValue> {
        let io = self.io();
        let result =
            async { preserve(&io, &decode(self.base())?, &self.path(), &self.hash()).await }.await;
        io.dispose()?;
        result
    }
}

mod journal {
    use super::{Header, JournalStore, Replay, decode, encode, recover};
    use wasm_bindgen::prelude::*;
    #[wasm_bindgen]
    extern "C" {
        pub type Io;
        #[wasm_bindgen(method,catch,js_name=openReplay)]
        async fn open_replay(this: &Io) -> Result<JsValue, JsValue>;
        #[wasm_bindgen(method,js_name=releaseReplay)]
        fn release_replay(this: &Io);
    }

    methods!(JournalStore {
        restore_files => restoreFiles() -> ();
        intents() -> Vec<String>;
        reserve => reserveReplay() -> ();
        load(id: &str) -> Option<Header>;
        excluded => skipPath(path: &str) -> bool;
        discard(journal: &str) -> ();
        remove(id: &str) -> ();
    }
        type Error = JsValue;
        type Replay = super::Io;
        fn release(&self) { self.release_replay(); }
        async fn open(&self) -> Result<Replay<super::Io>, JsValue> {
            let value = self.open_replay().await?;
            let get = |key: &str| js_sys::Reflect::get(&value, &key.into());
            Ok(Replay {
                io: get("io")?.unchecked_into(),
                base: decode(get("base")?)?,
                snapshot: decode(get("snapshot")?)?,
            })
        }
    );

    use js_sys::Promise;
    use sync_runtime::coordinator::Coordinator;
    use wasm_bindgen_futures::{JsFuture, future_to_promise};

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
        fn open(this: &Journal) -> Result<Io, JsValue>;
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
                let result = match journal.open() {
                    Ok(io) => recover(&state, &journal.owners(), &io).await,
                    Err(error) => Err(error),
                };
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

struct Buffer(js_sys::Uint8Array);
impl Bytes for Buffer {
    fn size(&self) -> usize {
        self.0.length() as usize
    }
    fn read(&self, offset: usize, dest: &mut [u8]) {
        self.0
            .subarray(offset as u32, (offset + dest.len()) as u32)
            .copy_to(dest);
    }
}

// Keep the buffers as JS references. Only the bounded comparison windows
// cross into WASM, and only when the journal needs a partial-write check.
#[wasm_bindgen]
extern "C" {
    type Buffers;
    #[wasm_bindgen(method, getter, catch)]
    fn compare(this: &Buffers) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn desired(this: &Buffers) -> bool;
    #[wasm_bindgen(method, getter)]
    fn disk(this: &Buffers) -> Option<js_sys::Uint8Array>;
    #[wasm_bindgen(method, getter)]
    fn previous(this: &Buffers) -> js_sys::Uint8Array;
    #[wasm_bindgen(method, getter)]
    fn received(this: &Buffers) -> js_sys::Uint8Array;
    #[wasm_bindgen(method,catch,js_name=downloadBytes)]
    async fn download_bytes(this: &Io, path: &str, restore: bool) -> Result<Buffers, JsValue>;
    #[wasm_bindgen(method,catch,js_name=mergeBytes)]
    async fn merge_bytes(this: &Io, check: bool) -> Result<Buffers, JsValue>;
}

fn partial(data: &Buffers) -> bool {
    let Some(disk) = data.disk() else {
        return false;
    };
    interrupted(
        &Buffer(disk),
        &Buffer(data.previous()),
        &Buffer(data.received()),
    )
}

methods!(Destination {
    replace() -> bool;
    create() -> bool;
    unchanged(expected: Option<&str>) -> bool;
    write() -> ();
    cancel() -> ();
}
    type Error = JsValue;
);

#[wasm_bindgen(js_name=installDownload)]
pub async fn install_download(
    #[wasm_bindgen(unchecked_param_type = "import('./recovery-ports').Destination")] io: Io,
    #[wasm_bindgen(
        unchecked_param_type = "{ expected: string | null; compare: boolean; create: boolean }"
    )]
    plan: JsValue,
) -> Result<bool, JsValue> {
    install(&io, decode(plan)?).await
}
