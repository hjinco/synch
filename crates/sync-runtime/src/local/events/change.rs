use super::*;
use crate::execution::coordinator::{Coordinator, Resources, Store, retry};
use serde::Deserialize;
use serde::Serialize;

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Change {
    Create,
    Modify,
    Delete,
    Rename {
        old_path: String,
        from_included: bool,
        has_file: bool,
    },
}

#[derive(Deserialize)]
pub struct Content {
    pub hash: String,
    pub stat: Option<Stat>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum FileRead {
    Grow { required: f64 },
    Deferred,
    Ready(Content),
}

#[allow(async_fn_in_trait)]
pub trait Observer: Events {
    /// Held across path admission, retries and the final entry update.
    type Reservation;
    /// Inspect the pre-record state under the final path guard, after any grow retries.
    #[cfg(feature = "test-support")]
    fn before_record(&self) {}
    /// A file moved while the vault was closed may have no pending edit.
    fn scan_pending(&self) -> bool {
        false
    }
    /// Load local admission policy after registering deletes, before reserving bytes.
    async fn prepare_local(&mut self) -> Result<(), Self::Error> {
        Ok(())
    }
    fn can_read(&self, _minimum: f64) -> bool {
        true
    }
    /// Register the delete first. Acquire any stage admission before resolving paths.
    async fn reserve_delete(&self) -> Result<Option<Self::Reservation>, Self::Error> {
        Ok(None)
    }
    async fn reserve(&self, minimum: f64) -> Result<Self::Reservation, Self::Error>;
    async fn read_file(&self, reservation: &Self::Reservation) -> Result<FileRead, Self::Error>;
}

/// What happened to a watcher event. Only decisions that require scheduler
/// work produce a local_file_queued notification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Queued,
    QueuedAndRescan,
    Pending,
    Rescan,
    AlreadyRecorded,
    DraftRemoved,
    UntrackedDelete,
    Suppressed,
    Deferred,
    Excluded,
    NotApplicable,
}

impl Decision {
    pub fn schedules_work(self) -> bool {
        matches!(
            self,
            Self::Queued | Self::QueuedAndRescan | Self::Pending | Self::Rescan
        )
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Outcome {
    #[serde(skip)]
    pub decision: Decision,
    pub operation: &'static str,
    pub path: String,
    #[serde(rename = "oldPath", skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Input {
    File,
    Delete,
}

struct Plan {
    operation: &'static str,
    path: String,
    original: Option<String>,
    rename_from: Option<String>,
    input: Input,
}

impl Change {
    fn plan(self, mut path: String) -> Result<Plan, Outcome> {
        let mut original = None;
        let mut rename_from = None;
        let (operation, input) = match self {
            Self::Create => ("create", Input::File),
            Self::Modify => ("modify", Input::File),
            Self::Delete => ("delete", Input::Delete),
            Self::Rename {
                old_path,
                from_included,
                has_file,
            } => {
                original = Some(old_path.clone());
                match (from_included, has_file) {
                    (false, false) => {
                        return Err(Outcome {
                            decision: Decision::Excluded,
                            operation: "rename",
                            path,
                            old_path: original,
                        });
                    }
                    (true, false) => path = old_path,
                    (true, true) => rename_from = Some(old_path),
                    (false, true) => (),
                }
                ("rename", if has_file { Input::File } else { Input::Delete })
            }
        };
        Ok(Plan {
            operation,
            path,
            original,
            rename_from,
            input,
        })
    }
}

impl Plan {
    fn finish(self, decision: Decision) -> Outcome {
        Outcome {
            decision,
            operation: self.operation,
            path: self.path,
            old_path: self.original,
        }
    }
    fn suppressed(&self, gate: &EventGate) -> bool {
        gate.contains(&self.path)
            || self
                .rename_from
                .as_deref()
                .is_some_and(|old| gate.contains(old))
    }
}

pub struct Observation<'a, E> {
    pub local_only: bool,
    pub gate: &'a EventGate,
    pub check: &'a dyn Fn() -> Result<(), E>,
}

/// Register a delete synchronously, before push can dispatch.
/// A watcher must reserve bytes before claiming paths, since pull may hold those
/// bytes while waiting for the same paths. Pull already owns a reservation.
pub fn observe<I: Observer, S: Store<Error = I::Error>>(
    state: Coordinator,
    store: S,
    mut io: I,
    path: String,
    change: Change,
    observation: Observation<'_, I::Error>,
) -> impl Future<Output = Result<Outcome, I::Error>> {
    let Observation {
        local_only,
        gate,
        check,
    } = observation;
    // Capture this before admission. A concurrent scan can finish after
    // skipping our locked path but before the watcher reads the file.
    let source = match change {
        Change::Create
        | Change::Rename {
            from_included: false,
            ..
        } => Source::Create,
        Change::Modify if io.scan_pending() => Source::PossibleMove,
        _ => Source::Edit,
    };
    let plan = change.plan(path);
    use sync_trace::evidence::{Local, Subject};
    enum Admission {
        Skip(Outcome),
        Ready(Plan, crate::execution::coordinator::Request),
        Reserve(Plan, Resources),
    }
    let admission = match plan {
        Err(outcome) => Admission::Skip(outcome),
        Ok(p) if p.suppressed(gate) => Admission::Skip(p.finish(Decision::Suppressed)),
        Ok(p) => {
            let keys = Resources {
                entries: vec![],
                paths: p
                    .rename_from
                    .iter()
                    .cloned()
                    .chain([p.path.clone()])
                    .collect(),
            };
            for path in &keys.paths {
                state.invalidate_upload(path);
            }
            if p.input == Input::File {
                Admission::Reserve(p, keys)
            } else {
                Admission::Ready(p, state.request(keys, None))
            }
        }
    };
    async move {
        if !matches!(admission, Admission::Skip(_)) {
            io.prepare_local().await?;
            check()?;
        }
        let (p, _guard, _reservation, event) = match admission {
            Admission::Skip(outcome) => return Ok(outcome),
            Admission::Ready(p, request) => {
                let reservation = io.reserve_delete().await?;
                check()?;
                let guard = request.resolve(&store).await?;
                (p, guard, reservation, Event::Delete { local_only })
            }
            Admission::Reserve(p, keys) => {
                let mut minimum = 0.;
                let mut remaining = crate::execution::coordinator::RETRIES;
                loop {
                    check()?;
                    if !io.can_read(minimum) {
                        state
                            .trace()
                            .local(Subject::path(&p.path), Local::DeferredRead);
                        return Ok(p.finish(Decision::Deferred));
                    }
                    let reservation = io.reserve(minimum).await?;
                    let guard = state.request(keys.clone(), None).resolve(&store).await?;
                    if p.suppressed(gate) {
                        return Ok(p.finish(Decision::Suppressed));
                    }
                    let read = retry(
                        async || {
                            check()?;
                            io.read_file(&reservation).await
                        },
                        |e| store.changed(e),
                    )
                    .await?;
                    match read {
                        FileRead::Deferred => {
                            state
                                .trace()
                                .local(Subject::path(&p.path), Local::DeferredRead);
                            return Ok(p.finish(Decision::Deferred));
                        }
                        // Drop both guards before waiting for more memory. A pull
                        // may hold the bytes while waiting for these same paths.
                        FileRead::Grow { required } => {
                            state.trace().local(Subject::path(&p.path), Local::Grow);
                            if remaining == 0 {
                                return Err(store.stale());
                            }
                            remaining -= 1;
                            minimum = required;
                        }
                        FileRead::Ready(Content { hash, stat }) => {
                            state.trace().local(Subject::path(&p.path), Local::Read);
                            let event = Event::Write {
                                hash,
                                stat,
                                old_path: p.rename_from.clone(),
                                source,
                            };
                            break (p, guard, Some(reservation), event);
                        }
                    }
                }
            }
        };
        if p.suppressed(gate) {
            return Ok(p.finish(Decision::Suppressed));
        }
        check()?;
        #[cfg(feature = "test-support")]
        io.before_record();
        let decision = record(&io, &p.path, event, &state, check).await?;
        Ok(p.finish(decision))
    }
}

/// Pull already holds its byte reservation and observed a disk change directly.
/// Claim the path before returning, then read under the lock. Watcher suppression
/// applies only to filesystem notifications caused by our own writes.
pub(crate) fn observe_pull<I: Events, S: Store<Error = I::Error>>(
    state: Coordinator,
    store: S,
    io: I,
    path: String,
    hash: impl Future<Output = Result<Option<String>, I::Error>>,
    check: impl Fn() -> Result<(), I::Error>,
) -> impl Future<Output = Result<bool, I::Error>> {
    let request = state.request(
        Resources {
            entries: vec![],
            paths: vec![path.clone()],
        },
        None,
    );
    async move {
        let _guard = request.resolve(&store).await?;
        check()?;
        let event = match hash.await? {
            Some(hash) => Event::Write {
                hash,
                stat: None,
                old_path: None,
                source: Source::Pull,
            },
            None => Event::Delete { local_only: true },
        };
        check()?;
        record(&io, &path, event, &state, &check)
            .await
            .map(Decision::schedules_work)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rename_only_claims_the_original_path_when_it_was_included() {
        let plan = |from_included, has_file| {
            Change::Rename {
                old_path: "old".into(),
                from_included,
                has_file,
            }
            .plan("new".into())
        };
        assert_eq!(
            plan(false, false).err().unwrap().decision,
            Decision::Excluded
        );
        let removed = plan(true, false).unwrap();
        assert_eq!(removed.path, "old");
        assert!(removed.input == Input::Delete);
        let added = plan(false, true).unwrap();
        assert_eq!(added.path, "new");
        assert!(added.rename_from.is_none());
        assert_eq!(
            plan(true, true).unwrap().rename_from.as_deref(),
            Some("old")
        );
    }
}
