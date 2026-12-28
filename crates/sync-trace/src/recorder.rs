use crate::{Event, File, HostEvent, MAX_RECORDS, Record, State, Trace, VERSION};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, VecDeque},
    rc::{Rc, Weak},
};

/// Private to the live recording. This type deliberately cannot be serialized.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct EntryId(pub u128);

/// Owns a single recording. Dropping it invalidates all outstanding observers.
pub struct Recorder(Rc<RefCell<History>>);

impl Recorder {
    pub fn new(initial: State) -> Self {
        Self(Rc::new(RefCell::new(History::new(initial))))
    }

    pub fn observer(&self) -> Observer {
        Observer(Rc::downgrade(&self.0))
    }

    pub fn record(&mut self, event: Event, after: State) {
        match event {
            Event::Host(observation) => self.observer().observe(observation),
            _ => self.0.borrow_mut().push(event, after),
        }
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
    // Private, bounded and never exported. Each alias is the sequence of
    // its first observation, independent of the actual identifier.
    files: BTreeMap<EntryId, Alias>,
    order: VecDeque<(u64, EntryId)>,
}

struct Alias {
    first: u64,
    last: u64,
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
            files: BTreeMap::new(),
            order: VecDeque::new(),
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
            self.files.clear();
            self.order.clear();
        }
        if self.trace.records.len() == MAX_RECORDS {
            self.pop();
        }
        self.trace.records.push_back(Record { seq, event, after });
        self.trace.end = seq;
    }

    fn pop(&mut self) -> Option<Record> {
        let old = self.trace.records.pop_front()?;
        self.trace.initial = old.after;
        self.trace.dropped = old.seq;
        // The first mention may have fallen out of the buffer while
        // a retry still refers to it. Keep one alias for that whole span.
        if let Some((_, id)) = self.order.pop_front_if(|(seq, _)| *seq == old.seq)
            && self
                .files
                .get(&id)
                .is_some_and(|alias| alias.last == old.seq)
        {
            self.files.remove(&id);
        }
        Some(old)
    }

    fn file(&mut self, id: EntryId) -> Option<u64> {
        let seq = self.trace.end.checked_add(1)?;
        self.order.push_back((seq, id));
        let alias = self.files.entry(id).or_insert(Alias {
            first: seq,
            last: seq,
        });
        alias.last = seq;
        Some(alias.first)
    }
}

/// A disabled recorder has no buffer. Timers and workers cannot keep the
/// history alive or append to a new recording after the original is dropped.
#[derive(Clone, Default)]
pub struct Observer(Weak<RefCell<History>>);

impl Observer {
    pub fn is_enabled(&self) -> bool {
        self.0.strong_count() != 0
    }

    pub fn observe(&self, event: HostEvent) {
        if let Some(history) = self.0.upgrade() {
            let mut history = history.borrow_mut();
            let state = history.current();
            history.push(Event::Host(event), state);
        }
    }

    pub fn files(&self, activity: u64) -> Option<FileTrace> {
        let history = self.0.upgrade()?;
        let state = history.borrow().current();
        Some(FileTrace {
            recorder: self.clone(),
            activity,
            store: state.store_epoch,
            generation: state.control.generation,
            windows: Cell::new(0),
        })
    }
}

pub struct FileTrace {
    recorder: Observer,
    activity: u64,
    store: u64,
    generation: u64,
    windows: Cell<u64>,
}

/// A worker delivery starts at one in every new admission window. Keep the
/// number on the caller's stack so a late completion retains its own scope.
pub struct WindowTrace<'a> {
    files: &'a FileTrace,
    number: u64,
}

impl WindowTrace<'_> {
    pub fn planned(&self, entry: EntryId, command: File) {
        self.files.record(Some(self.number), entry, command);
    }
}

impl FileTrace {
    pub fn window(&self) -> WindowTrace<'_> {
        let number = self.windows.get().saturating_add(1);
        self.windows.set(number);
        WindowTrace {
            files: self,
            number,
        }
    }

    pub fn planned(&self, entry: EntryId, command: File) {
        self.record(None, entry, command);
    }

    fn record(&self, window: Option<u64>, entry: EntryId, command: File) {
        let Some(history) = self.recorder.0.upgrade() else {
            return;
        };
        let mut history = history.borrow_mut();
        let state = history.current();
        if self.store != state.store_epoch || self.generation != state.control.generation {
            return;
        }
        let Some(file) = history.file(entry) else {
            return;
        };
        let event = HostEvent::File {
            activity: self.activity,
            window,
            file,
            command,
        };
        history.push(Event::Host(event), state);
    }
}
