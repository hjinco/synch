//! Interrupt a particular occurrence of a host operation. A pause leaves the
//! future alive so the test can inspect durable state before cancellation runs.
use super::Gate;
use std::cell::Cell;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Point {
    UploadScan,
    JournalSaved,
    FileWritten,
    FileRemoved,
    FileMoved,
    BeforeEntryCommit,
    EntryStored,
    PushStored,
    JournalRemoved,
    BeforeCheckpoint,
    CheckpointSaved,
    ServerCommitted,
}

#[derive(Clone, Copy)]
enum Action {
    Pause,
    Fail,
}

#[derive(Default)]
pub(crate) struct Faults {
    armed: Cell<Option<(Point, usize, Action)>>,
    paused: Cell<Option<Point>>,
    gate: Gate,
}

impl Faults {
    fn arm(&self, point: Point, nth: usize, action: Action) {
        assert!(nth > 0 && self.armed.get().is_none() && self.paused.get().is_none());
        self.armed.set(Some((point, nth, action)));
    }

    pub fn pause(&self, point: Point, nth: usize) {
        self.arm(point, nth, Action::Pause);
    }

    pub fn fail(&self, point: Point, nth: usize) {
        self.arm(point, nth, Action::Fail);
    }

    pub fn assert_paused(&self, point: Point) {
        assert_eq!(self.paused.get(), Some(point));
    }

    pub fn resume(&self) {
        assert!(self.paused.take().is_some());
        self.gate.open();
    }

    pub async fn hit(&self, point: Point) -> Result<(), String> {
        let Some((target, left, action)) = self.armed.get() else {
            return Ok(());
        };
        if point != target {
            return Ok(());
        }
        if left > 1 {
            self.armed.set(Some((point, left - 1, action)));
            return Ok(());
        }
        self.armed.set(None);
        match action {
            Action::Fail => Err(format!("injected failure at {point:?}")),
            Action::Pause => {
                self.paused.set(Some(point));
                self.gate.close();
                self.gate.wait().await;
                Ok(())
            }
        }
    }
}

impl sync_vault_store::fixture::CommitHooks for Faults {
    async fn before_commit(&self) -> Result<(), String> {
        self.hit(Point::BeforeEntryCommit).await
    }

    async fn after_commit(&self) -> Result<(), String> {
        self.hit(Point::EntryStored).await
    }
}
