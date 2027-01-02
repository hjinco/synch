use super::Change;

pub use sync_trace::evidence::Change as Kind;

pub struct Rename<F> {
    pub old_path: String,
    pub from_included: bool,
    pub file: Option<F>,
}

#[derive(Clone, Copy)]
pub enum Inspection<F> {
    Ignore,
    Missing,
    File(F),
}

/// Only the kind is read at admission. File access and watcher inspection
/// must wait for earlier edits, and stale callbacks must not read the file.
#[allow(async_fn_in_trait)]
pub trait Source {
    type Error;
    type File;
    /// Time since the latest notification for this change, including any
    /// host coalescing and time spent in the local queue.
    fn elapsed_ms(&self) -> f64 {
        0.
    }
    fn kind(&self) -> Result<Kind, Self::Error>;
    fn current(&self) -> Result<bool, Self::Error>;
    fn path(&self) -> Result<String, Self::Error>;
    fn file(&self) -> Self::File;
    fn rename(&self) -> Result<Rename<Self::File>, Self::Error>;
    async fn inspect(&self) -> Result<Inspection<Self::File>, Self::Error>;
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Skipped {
    Expired(Option<String>),
    Ignored(Option<String>),
}

pub(crate) struct Observed<F> {
    pub path: String,
    pub change: Change,
    pub file: Option<F>,
}

/// Resolve the event only after admission. Inspection can yield to a newer watcher.
pub(crate) async fn resolve<S: Source>(
    event: &S,
    kind: Kind,
    check: &dyn Fn() -> Result<(), S::Error>,
) -> Result<Result<Observed<S::File>, Skipped>, S::Error> {
    if !event.current()? {
        return Ok(Err(Skipped::Expired(None)));
    }
    check()?;
    // Bind the path before an asynchronous inspection, but ignore malformed
    // paths for watcher events that do not describe a change.
    let path = event.path();
    let (change, file) = match kind {
        Kind::Create => (Change::Create, Some(event.file())),
        Kind::Modify => (Change::Modify, Some(event.file())),
        Kind::Delete => (Change::Delete, None),
        Kind::Rename => {
            let Rename {
                old_path,
                from_included,
                file,
            } = event.rename()?;
            (
                Change::Rename {
                    old_path,
                    from_included,
                    has_file: file.is_some(),
                },
                file,
            )
        }
        Kind::Watch => {
            let change = match event.inspect().await? {
                Inspection::Ignore => return Ok(Err(Skipped::Ignored(path.ok()))),
                Inspection::Missing => (Change::Delete, None),
                Inspection::File(file) => (Change::Modify, Some(file)),
            };
            check()?;
            if !event.current()? {
                return Ok(Err(Skipped::Expired(path.ok())));
            }
            change
        }
    };
    let path = path?;
    check()?;
    Ok(Ok(Observed { path, change, file }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::cell::Cell;

    struct Watch {
        current: Cell<bool>,
        inspection: Inspection<u8>,
        expire: bool,
        path: Option<&'static str>,
    }
    impl Source for Watch {
        type Error = &'static str;
        type File = u8;
        fn kind(&self) -> Result<Kind, Self::Error> {
            Ok(Kind::Watch)
        }
        fn current(&self) -> Result<bool, Self::Error> {
            Ok(self.current.get())
        }
        fn path(&self) -> Result<String, Self::Error> {
            self.path.map(str::to_owned).ok_or("invalid path")
        }
        fn file(&self) -> u8 {
            panic!("watch must inspect the path")
        }
        fn rename(&self) -> Result<Rename<u8>, Self::Error> {
            Err("unexpected rename")
        }
        async fn inspect(&self) -> Result<Inspection<u8>, Self::Error> {
            self.current.set(!self.expire);
            Ok(self.inspection)
        }
    }

    #[test]
    fn skipped_callbacks_keep_only_the_path_already_read() {
        for (current, inspection, expire, expected) in [
            (false, Inspection::File(1), false, Skipped::Expired(None)),
            (
                true,
                Inspection::Ignore,
                false,
                Skipped::Ignored(Some("a".into())),
            ),
            (
                true,
                Inspection::Missing,
                true,
                Skipped::Expired(Some("a".into())),
            ),
        ] {
            let event = Watch {
                current: Cell::new(current),
                inspection,
                expire,
                path: Some("a"),
            };
            let observed = resolve(&event, Kind::Watch, &|| Ok(()))
                .now_or_never()
                .unwrap()
                .unwrap();
            assert_eq!(observed.err(), Some(expected));
        }
    }

    #[test]
    fn only_a_current_actionable_watch_requires_a_valid_path() {
        for (inspection, expire, ignored) in [
            (Inspection::Ignore, false, true),
            (Inspection::Missing, true, true),
            (Inspection::File(1), false, false),
        ] {
            let event = Watch {
                current: Cell::new(true),
                inspection,
                expire,
                path: None,
            };
            let result = resolve(&event, Kind::Watch, &|| Ok(()))
                .now_or_never()
                .unwrap();
            if ignored {
                assert!(matches!(result, Ok(Err(_))));
            } else {
                assert!(matches!(result, Err("invalid path")));
            }
        }
    }
}
