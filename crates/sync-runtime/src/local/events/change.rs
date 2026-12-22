use super::*;
use crate::coordinator::{Coordinator, Resources, Store, retry};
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

#[derive(Serialize, Debug, PartialEq)]
#[serde(untagged)]
pub enum Outcome {
    Skipped(&'static str),
    Queued {
        operation: &'static str,
        path: String,
        #[serde(rename = "oldPath", skip_serializing_if = "Option::is_none")]
        old_path: Option<String>,
    },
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
    fn plan(self, mut path: String) -> Option<Plan> {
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
                    (false, false) => return None,
                    (true, false) => path = old_path,
                    (true, true) => rename_from = Some(old_path),
                    (false, true) => (),
                }
                ("rename", if has_file { Input::File } else { Input::Delete })
            }
        };
        Some(Plan {
            operation,
            path,
            original,
            rename_from,
            input,
        })
    }
}

impl Plan {
    fn skipped(&self) -> Outcome {
        Outcome::Skipped(if self.operation == "delete" {
            "untracked-delete"
        } else {
            "ignored"
        })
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
    enum Admission {
        Skip(Outcome),
        Ready(Plan, crate::coordinator::Request),
        Reserve(Plan, Resources),
    }
    let admission = match plan {
        None => Admission::Skip(Outcome::Skipped("ignored")),
        Some(p) if p.suppressed(gate) => Admission::Skip(p.skipped()),
        Some(p) => {
            let keys = Resources {
                entries: vec![],
                paths: p
                    .rename_from
                    .iter()
                    .cloned()
                    .chain([p.path.clone()])
                    .collect(),
            };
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
                let mut remaining = crate::coordinator::RETRIES;
                loop {
                    check()?;
                    if !io.can_read(minimum) {
                        return Ok(p.skipped());
                    }
                    let reservation = io.reserve(minimum).await?;
                    let guard = state.request(keys.clone(), None).resolve(&store).await?;
                    if p.suppressed(gate) {
                        return Ok(p.skipped());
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
                        FileRead::Deferred => return Ok(p.skipped()),
                        // Drop both guards before waiting for more memory. A pull
                        // may hold the bytes while waiting for these same paths.
                        FileRead::Grow { required } => {
                            if remaining == 0 {
                                return Err(store.stale());
                            }
                            remaining -= 1;
                            minimum = required;
                        }
                        FileRead::Ready(Content { hash, stat }) => {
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
            return Ok(p.skipped());
        }
        check()?;
        if !record(&io, &p.path, event, &state, check).await? {
            return Ok(p.skipped());
        }
        Ok(Outcome::Queued {
            operation: p.operation,
            path: p.path,
            old_path: p.original,
        })
    }
}

/// Pull already holds its byte reservation and observed a disk change directly.
/// Claim the path before returning, then read under the lock. Watcher suppression
/// applies only to filesystem notifications caused by our own writes.
pub fn observe_pull<I: Events, S: Store<Error = I::Error>>(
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
        record(&io, &path, event, &state, &check).await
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
        assert!(plan(false, false).is_none());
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
