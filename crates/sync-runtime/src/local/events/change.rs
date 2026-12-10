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

#[allow(async_fn_in_trait)]
pub trait Observer: Events {
    /// Held across path admission, retries and the final entry update.
    type FileRead;
    async fn reserve(&self) -> Result<Self::FileRead, Self::Error>;
    async fn read_file(&self, read: &Self::FileRead) -> Result<Content, Self::Error>;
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
    io: I,
    path: String,
    change: Change,
    observation: Observation<'_, I::Error>,
) -> impl Future<Output = Result<Outcome, I::Error>> {
    let Observation {
        local_only,
        gate,
        check,
    } = observation;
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
        let (p, request, file) = match admission {
            Admission::Skip(outcome) => return Ok(outcome),
            Admission::Ready(p, request) => (p, request, None),
            Admission::Reserve(p, keys) => {
                check()?;
                let file = io.reserve().await?;
                (p, state.request(keys, None), Some(file))
            }
        };
        let _guard = request.resolve(&store).await?;
        if p.suppressed(gate) {
            return Ok(p.skipped());
        }
        let event = match &file {
            Some(file) => {
                let Content { hash, stat } = retry(
                    async || {
                        check()?;
                        io.read_file(file).await
                    },
                    |e| store.changed(e),
                )
                .await?;
                if p.suppressed(gate) {
                    return Ok(p.skipped());
                }
                Event::Write {
                    hash,
                    stat,
                    old_path: p.rename_from.clone(),
                    during_pull: false,
                }
            }
            None => Event::Delete { local_only },
        };
        check()?;
        if !record(&io, &p.path, event, check).await? {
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
                during_pull: true,
            },
            None => Event::Delete { local_only: true },
        };
        check()?;
        record(&io, &path, event, &check).await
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
