//! Pull sealed binary chunks at host yield points. No event crosses the
//! boundary individually. The reader can outlive a stopped runtime.
use crate::{local::encode, runtime::SyncRuntime};
use js_sys::{Error, Promise};
use sync_runtime::analysis;
use sync_trace::archive::{self, Archive, Platform, Segment, Signal, Stream};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

#[wasm_bindgen]
pub struct TraceStream(Stream, sync_trace::Observer);

const VISIBLE_ROWS: usize = 512;

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=openTrace)]
    pub fn open_trace(&self, session: &[u8], version: &[u32], mobile: bool) -> Option<TraceStream> {
        let platform = if mobile {
            Platform::Mobile
        } else {
            Platform::Desktop
        };
        let manifest = sync_runtime::driver::trace::manifest(
            session.try_into().ok()?,
            version.try_into().ok()?,
            platform,
            self.engine.active_protocol(),
        );
        let observer = self.engine.trace_observer();
        Some(TraceStream(observer.stream(manifest)?, observer))
    }
}

#[wasm_bindgen]
impl TraceStream {
    /// Read only the unseen tail of a visible log view. No storage work.
    #[wasm_bindgen(unchecked_return_type = "Array<{sequence:string; event:unknown}>")]
    pub fn recent(&self, after: u64) -> Result<JsValue, JsValue> {
        rows(self.1.recent(after, VISIBLE_ROWS).iter())
    }

    pub fn issue(&self, epoch: u64, phase: &str, classification: &str) {
        use sync_trace::evidence::{Area, Detail, Failure, Subject};
        let scope = self.1.scope();
        if scope.store_epoch() != epoch {
            return;
        }
        let area = match phase {
            "store_initialization" => Area::Store,
            "auto_sync_initialization" => Area::Startup,
            "auto_sync_resume" => Area::Resume,
            "auto_sync" => Area::AutoSync,
            "reconcile" => Area::Reconcile,
            "sync_event_handling" => Area::Watcher,
            "file_rule_update" => Area::Rules,
            "local_state_reset" => Area::Reset,
            "hidden_folder_scan" => Area::HiddenFolder,
            _ => return,
        };
        let reason = match classification {
            "offline" => Failure::Offline,
            "remote_vault_unavailable" => Failure::RemoteUnavailable,
            "storage_quota_exceeded" => Failure::Quota,
            "rollback_rejected" => Failure::Rollback,
            _ => Failure::Unexpected,
        };
        scope.note(Subject::default(), || Detail::Issue { area, reason });
        self.1.seal();
    }

    /// Capture before starting an asynchronous read. Reattachment within
    /// the same opt-in interval invalidates all outstanding observations.
    pub fn epoch(&self) -> u64 {
        self.1.scope().store_epoch()
    }

    /// The path is used only as a transient alias key. Unknown tags are
    /// rejected before recording, even for a mismatched host version.
    pub fn snapshot(&self, epoch: u64, path: &str, stage: &str, check: &str) {
        let scope = self.1.scope();
        if scope.store_epoch() != epoch {
            return;
        }
        use sync_trace::evidence::{Check, Local, Stage, Subject};
        let stage = match stage {
            "scan" => Stage::Scan,
            "event" => Stage::Event,
            "upload" => Stage::Upload,
            "verify" => Stage::Verify,
            "attachment" => Stage::Attachment,
            _ => return,
        };
        let check = match check {
            "listing" => Check::Listing,
            "missing" => Check::Missing,
            "byte_count" => Check::ByteCount,
            "content" => Check::Content,
            "after_read" => Check::AfterRead,
            "read_limit" => Check::ReadLimit,
            "before_read" => Check::BeforeRead,
            "ctime" => Check::CreationTime,
            "mtime" => Check::ModifiedTime,
            _ => return,
        };
        let same_content = match check {
            Check::CreationTime | Check::ModifiedTime => Some(true),
            Check::Content => Some(false),
            _ => None,
        };
        scope.local(
            Subject::path(path),
            Local::Snapshot {
                stage,
                check,
                same_content,
            },
        );
    }

    /// 0 = closed, 1 = arm deadline, 2 = sealed batch ready.
    #[wasm_bindgen(unchecked_return_type = "Promise<0 | 1 | 2>")]
    pub fn signal(&self) -> Promise {
        let stream = self.0.clone();
        future_to_promise(async move {
            Ok(match stream.signal().await {
                Signal::Closed => 0,
                Signal::Dirty => 1,
                Signal::Ready => 2,
            }
            .into())
        })
    }

    pub fn seal(&self) {
        self.0.seal();
    }
    pub fn take(&self) -> Option<Vec<u8>> {
        self.0.take()
    }
    pub fn dropped(&self) -> bool {
        self.0.dropped()
    }
}

fn error(e: archive::Error) -> JsValue {
    Error::new(&e.to_string()).into()
}

/// Only used on explicit export, never on a transfer.
#[wasm_bindgen]
#[derive(Default)]
pub struct TraceArchive(Archive);

#[wasm_bindgen]
impl TraceArchive {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn append(&mut self, bytes: &[u8], durable: bool) -> Result<(), JsValue> {
        self.0.append(bytes, durable).map_err(error)
    }
    pub fn finish(self) -> Result<Vec<u8>, JsValue> {
        self.0.finish().map_err(error)
    }
}

#[wasm_bindgen(js_name=traceRange, unchecked_return_type="{ session: string; after: string; end: string; closed: boolean }")]
pub fn range(bytes: &[u8]) -> Result<JsValue, JsValue> {
    let frame = Segment::decode(bytes).map_err(error)?;
    encode(&serde_json::json!({
        "session": format!("{:032x}", u128::from_be_bytes(frame.manifest.session)),
        "after": frame.trace.dropped.to_string(), "end": frame.trace.end.to_string(),
        "closed": frame.closed,
    }))
}

fn rows<'a>(records: impl Iterator<Item = &'a sync_trace::Record>) -> Result<JsValue, JsValue> {
    let items: Vec<_> = records
        .map(|r| {
            let mut row = serde_json::json!({"sequence":r.seq.to_string(),"event":r.event});
            analysis::portable(&mut row);
            row
        })
        .collect();
    encode(&items)
}

/// A view has a fixed-size tail. Export always takes the original frames.
#[wasm_bindgen(js_name=traceEvents,unchecked_return_type="Array<{sequence:string; event:unknown}>")]
pub fn events(bytes: &[u8], limit: u32) -> Result<JsValue, JsValue> {
    let frame = Segment::decode(bytes).map_err(error)?;
    let records = &frame.trace.records;
    rows(
        records.range(
            records
                .len()
                .saturating_sub((limit as usize).min(VISIBLE_ROWS))..,
        ),
    )
}
