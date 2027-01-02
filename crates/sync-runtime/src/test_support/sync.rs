//! Scripted pages exercise individual pulls. A device pair shares an encrypted remote
//! and runs the same store, journal and file operations across pushes and pulls.
pub(crate) use disk::hash;
pub(crate) use roundtrip::{Device, pair};
mod disk;
mod encrypted;
mod failures;
mod journal;
mod listing;
mod paths;
mod recovery;
mod replica;
mod roundtrip;
mod workspace;
use disk::Disk;
use sync_content::Metadata;
use sync_vault_store::{self as store, read};

use crate::Progress;
use crate::execution::{
    listing::{After, Request},
    selection::{
        Lookup, Marker, PathFilter, SelectionCache, SelectionCheck, SelectionStore,
        has_newly_included_files,
    },
};
use crate::test_support::{Gate, faults::Point};
use crate::transfer::v2::pull::*;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet, VecDeque},
};

const TEST_TIME: sync_rules::LocalTime = sync_rules::LocalTime {
    year: 2026,
    month: 1,
    day: 2,
    hour: 3,
    minute: 4,
    second: 5,
};

type Result<T> = std::result::Result<T, String>;

#[derive(serde::Serialize, serde::Deserialize)]
struct Waiting {
    dependencies: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApplyMode {
    RecordPlans,
    WriteFiles,
}

#[derive(Default)]
struct EntryGate {
    target: Cell<Option<&'static str>>,
    reached: Cell<bool>,
    gate: Gate,
}

impl EntryGate {
    fn pause(&self, entry: &'static str) {
        assert!(self.target.replace(Some(entry)).is_none());
        self.reached.set(false);
        self.gate.close();
    }

    async fn wait(&self, entry: &str) {
        if self.target.get() == Some(entry) {
            self.reached.set(true);
            self.gate.wait().await;
        }
    }

    fn resume(&self) {
        let target = self.target.take().expect("no entry paused");
        assert!(self.reached.get(), "entry {target} never reached the gate");
        self.gate.open();
    }
}

#[derive(Default)]
struct PullGates {
    authorizing: Gate,
    targeted: Gate,
    next_page: Gate,
    decode_entry: EntryGate,
    download: Gate,
    download_entry: EntryGate,
    write: Gate,
}

#[derive(Default)]
struct Failures {
    close: Cell<bool>,
    checkpoint: Option<u64>,
    apply: bool,
    decode: bool,
    content: Option<String>,
    stale_download: Cell<bool>,
    retry_apply: Cell<Option<(&'static str, usize)>>,
}

#[derive(Default)]
struct Trace {
    command_events: std::rc::Rc<RefCell<Vec<&'static str>>>,
    requests: RefCell<Vec<Value>>,
    decoded: RefCell<Vec<String>>,
    downloads: RefCell<Vec<String>>,
    plans: RefCell<Vec<Application>>,
    checkpoints: RefCell<Vec<u64>>,
    progress: RefCell<Vec<(bool, usize, usize)>>,
    rollbacks: RefCell<Vec<Value>>,
    recoveries: Cell<usize>,
    change_notices: Cell<usize>,
    queued_edits: Cell<usize>,
}

#[derive(Default)]
struct SelectionState {
    markers: RefCell<Vec<Marker>>,
    check: RefCell<Option<SelectionCheck<(u64, u32)>>>,
    scans: Cell<usize>,
    lookups: RefCell<Vec<Vec<String>>>,
    remembered: Cell<Option<bool>>,
    excluded: HashSet<String>,
    denied: HashSet<String>,
}

#[derive(Default)]
struct PolicySettings {
    prefer_remote: Cell<bool>,
    wall_clock: Cell<Option<sync_rules::LocalTime>>,
    policy_reads: Cell<usize>,
    managed_reads: Cell<usize>,
}

#[derive(Default)]
struct Slots {
    active: RefCell<HashSet<usize>>,
    peak: Cell<usize>,
}

impl Slots {
    fn reserve(&self, slot: usize) {
        let mut active = self.active.borrow_mut();
        assert!(active.insert(slot), "slot {slot} already reserved");
        self.peak.set(self.peak.get().max(active.len()));
    }

    fn assert_reserved(&self, slot: usize) {
        assert!(
            self.active.borrow().contains(&slot),
            "slot {slot} not reserved"
        );
    }

    fn release(&self, slot: usize) {
        assert!(
            self.active.borrow_mut().remove(&slot),
            "slot {slot} already released"
        );
    }
}

enum PageSource {
    Scripted(RefCell<VecDeque<Result<Page>>>),
    Shared(std::rc::Rc<roundtrip::Remote>),
}

impl PageSource {
    fn scripted(pages: Vec<Page>) -> Self {
        Self::Scripted(RefCell::new(pages.into_iter().map(Ok).collect()))
    }

    fn script(&self) -> &RefCell<VecDeque<Result<Page>>> {
        let Self::Scripted(pages) = self else {
            panic!("cannot script a shared remote");
        };
        pages
    }

    async fn list(&self, request: &Request, next_page: &Gate) -> Result<Page> {
        match self {
            Self::Shared(remote) => remote.list(request),
            Self::Scripted(pages) => {
                if request.after.is_some() {
                    next_page.wait().await;
                }
                pages.borrow_mut().pop_front().expect("unexpected page")
            }
        }
    }
}

pub(crate) struct Vault {
    disk: Disk,
    source: PageSource,
    mode: ApplyMode,
    options: Options,
    encrypted: Option<payload::Payloads<encrypted::Host<encrypted::Downloads>>>,
    cursor: Cell<u64>,
    gates: PullGates,
    fail: Failures,
    trace: Trace,
    selection: SelectionState,
    policy: PolicySettings,
    slots: Slots,
}

fn state(id: &str, seq: u64) -> State {
    State {
        entry_id: id.into(),
        revision: 1,
        updated_seq: seq,
        updated_at: 0.,
        deleted: false,
        blob_id: Some(id.into()),
        blob_size: None,
        encrypted_metadata: format!("{id}.md"),
    }
}
fn at(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        encrypted_metadata: path.into(),
        revision,
        ..state(id, seq)
    }
}

fn page(target: u64, more: bool, entries: Vec<State>) -> Page {
    Page {
        target_cursor: target,
        has_more: more,
        next_after: entries.last().filter(|_| more).map(|e| After {
            entry_id: e.entry_id.clone(),
            updated_seq: e.updated_seq,
        }),
        entries,
    }
}
fn options() -> Options {
    Options {
        read_only: false,
        atomic_writes: true,
        capture_replacements: false,
        selection: true,
        check_exclusions: false,
        concurrency: 3,
        window_size: 1,
    }
}
impl Vault {
    fn new(source: PageSource, mode: ApplyMode) -> Self {
        let mut options = options();
        if mode == ApplyMode::WriteFiles {
            options.window_size = 100;
        }
        Self {
            source,
            mode,
            options,
            encrypted: None,
            disk: Disk::default(),
            cursor: Cell::new(0),
            gates: PullGates::default(),
            fail: Failures::default(),
            trace: Trace::default(),
            selection: SelectionState::default(),
            policy: PolicySettings::default(),
            slots: Slots::default(),
        }
    }

    fn record_plans(pages: Vec<Page>) -> Self {
        Self::new(PageSource::scripted(pages), ApplyMode::RecordPlans)
    }

    fn write_files(pages: Vec<Page>, blobs: &[(&str, &str)]) -> Self {
        let mut v = Self::new(PageSource::scripted(pages), ApplyMode::WriteFiles);
        for (id, body) in blobs {
            v.disk
                .blobs
                .insert(id.to_string(), body.as_bytes().to_vec());
        }
        v
    }
    fn service(&self) -> PullService<'_, Self> {
        PullService::new(
            Default::default(),
            self,
            Options {
                check_exclusions: !self.disk.hidden.is_empty(),
                ..self.options
            },
        )
    }
    fn pull(&self) -> Result<ResultSummary> {
        let result = self
            .service()
            .pull_once()
            .now_or_never()
            .expect("blocked pull");
        self.drained();
        result
    }
    #[track_caller]
    fn drained(&self) {
        let active = self.slots.active.borrow();
        assert!(active.is_empty(), "unreleased pull slots: {active:?}");
    }
    fn recover_ids(&self, ids: &[&str]) -> Result<()> {
        let result = self
            .service()
            .recover_entry_states(ids.iter().map(|s| s.to_string()).collect())
            .now_or_never()
            .unwrap();
        self.drained();
        result
    }
}

fn deleted(id: &str, path: &str, seq: u64, revision: u64) -> State {
    State {
        deleted: true,
        blob_id: None,
        ..at(id, path, seq, revision)
    }
}
