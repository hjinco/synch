use crate::archive::{Manifest, Stream, stream::Producer};
use crate::evidence::{Detail, Evidence, Local, Subject};
use crate::{Event, HostEvent, MAX_RECORDS, Record, State, Trace, VERSION};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    rc::{Rc, Weak},
};

/// Owns a single recording. Dropping it invalidates all outstanding observers.
pub struct Recorder(Rc<RefCell<History>>);

impl Recorder {
    pub fn new(initial: State) -> Self {
        Self(Rc::new(RefCell::new(History::new(initial))))
    }

    pub fn observer(&self) -> Observer {
        Observer(Rc::downgrade(&self.0))
    }

    pub fn record(&self, event: Event, after: State) {
        match event {
            Event::Host(observation) => self.observer().observe(observation),
            _ => self.0.borrow_mut().push(event, after),
        }
    }

    pub fn last(&self) -> Option<Record> {
        self.0.borrow().trace.records.back().copied()
    }

    pub fn snapshot(&self) -> Trace {
        self.0.borrow().trace.clone()
    }

    pub fn finish(self) -> Trace {
        Rc::into_inner(self.0)
            .expect("the recorder is the only owner")
            .into_inner()
            .trace
    }
}

struct History {
    pub trace: Trace,
    producer: Option<Producer>,
    aliases: [Aliases; 4],
}

impl History {
    pub fn new(initial: State) -> Self {
        Self {
            trace: Trace {
                version: VERSION,
                dropped: 0,
                end: 0,
                initial,
                records: VecDeque::new(),
            },
            producer: None,
            aliases: Default::default(),
        }
    }

    fn current(&self) -> State {
        self.trace
            .records
            .back()
            .map_or(self.trace.initial, |r| r.after)
    }

    fn push(&mut self, event: Event, after: State) {
        let Some(seq) = self.trace.end.checked_add(1) else {
            return;
        };
        if after.store_epoch != self.current().store_epoch {
            self.aliases = Default::default();
        }
        if self.trace.records.len() == MAX_RECORDS
            && let Some(old) = self.trace.records.pop_front()
        {
            self.trace.initial = old.after;
            self.trace.dropped = old.seq;
        }
        let record = Record { seq, event, after };
        if let Some(producer) = &self.producer {
            producer.append(record);
        }
        self.trace.records.push_back(record);
        self.trace.end = seq;
    }
}

/// A disabled recorder has no buffer. Timers and workers cannot keep the
/// history alive or append to a new recording after the original is dropped.
#[derive(Clone, Default)]
pub struct Observer(Weak<RefCell<History>>);

impl Observer {
    /// Attach a single writer to the active interval. Never transfer any
    /// records from before attachment or resurrect a stopped recorder.
    pub fn stream(&self, manifest: Manifest) -> Option<Stream> {
        let inner = self.0.upgrade()?;
        let mut history = inner.borrow_mut();
        if history.producer.is_some() {
            return None;
        }
        let (producer, stream) = Producer::open(manifest, history.current(), history.trace.end);
        history.producer = Some(producer);
        Some(stream)
    }

    /// Read a bounded tail only while the user is inspecting the live run.
    /// Never seal the active frame or wake the writer to update a view.
    pub fn recent(&self, after: u64, limit: usize) -> Vec<Record> {
        let Some(history) = self.0.upgrade() else {
            return Vec::new();
        };
        let history = history.borrow();
        let count = history.trace.records.len();
        let fresh = history.trace.end.saturating_sub(after).min(limit as u64) as usize;
        history
            .trace
            .records
            .range(count.saturating_sub(fresh)..)
            .copied()
            .collect()
    }

    /// Request an early flush after a failure, never wait for storage.
    pub fn seal(&self) {
        if let Some(history) = self.0.upgrade()
            && let Some(producer) = &history.borrow().producer
        {
            producer.seal();
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.0.strong_count() != 0
    }

    pub fn note(&self, observation: impl FnOnce() -> HostEvent) {
        if self.is_enabled() {
            self.observe(observation());
        }
    }

    pub fn observe(&self, event: HostEvent) {
        if let Some(history) = self.0.upgrade() {
            let mut history = history.borrow_mut();
            let state = history.current();
            history.push(Event::Host(event), state);
        }
    }

    pub fn scope(&self) -> Scope {
        let Some(history) = self.0.upgrade() else {
            return Scope::default();
        };
        let store = history.borrow().current().store_epoch;
        Scope {
            recorder: self.clone(),
            store,
            cause: None,
        }
    }
}

// Bound both string data and the number of tree nodes. Losing an alias
// starts a fresh namespace and marks the gap instead of guessing identity.
#[derive(Default)]
struct Aliases {
    bytes: usize,
    names: BTreeMap<Box<str>, u64>,
}

impl Aliases {
    fn claim(&mut self, key: Option<&str>, seq: u64, lost: &mut bool) -> Option<u64> {
        let key = key?;
        if let Some(id) = self.names.get(key) {
            return Some(*id);
        }
        const BUDGET: usize = 128 * 1024;
        if key.is_empty() || key.len() > 4096 {
            *lost = true;
            return None;
        }
        let charge = 96 + key.len();
        if self.bytes + charge > BUDGET {
            self.names.clear();
            self.bytes = 0;
            *lost = true;
        }
        self.bytes += charge;
        self.names.insert(key.into(), seq);
        Some(seq)
    }
}

/// A copy follows a single attachment. A detached store or an obsolete
/// recording interval can never write through the handle of its successor.
#[derive(Clone, Default)]
pub struct Scope {
    cause: Option<u64>,
    recorder: Observer,
    store: u64,
}

impl std::fmt::Debug for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Scope").finish_non_exhaustive()
    }
}

impl Scope {
    pub fn store_epoch(&self) -> u64 {
        self.store
    }

    pub fn because(mut self, cause: Option<u64>) -> Self {
        self.cause = cause.or(self.cause);
        self
    }

    pub fn enabled(&self) -> bool {
        self.recorder
            .0
            .upgrade()
            .is_some_and(|h| h.borrow().current().store_epoch == self.store)
    }

    pub fn local(&self, subject: Subject<'_>, event: Local) -> Option<u64> {
        self.note(subject, || Detail::Local(event))
    }

    pub fn note(&self, subject: Subject<'_>, event: impl FnOnce() -> Detail) -> Option<u64> {
        let inner = self.recorder.0.upgrade()?;
        let detail = event();
        let mut history = inner.borrow_mut();
        let state = history.current();
        if state.store_epoch != self.store {
            return None;
        }
        let seq = history.trace.end.checked_add(1)?;
        let mut lost = false;
        let [files, paths, edits, submissions] = &mut history.aliases;
        let evidence = Evidence {
            cause: subject.cause.or(self.cause),
            file: files.claim(subject.file, seq, &mut lost),
            path: paths.claim(subject.path, seq, &mut lost),
            edit: edits.claim(subject.edit, seq, &mut lost),
            submission: submissions.claim(subject.submission, seq, &mut lost),
            aliases_lost: lost,
            detail,
        };
        history.push(Event::Host(HostEvent::Evidence(evidence)), state);
        Some(seq)
    }
}
