use super::*;
use crate::local::events::{Change, Decision, Outcome, dispatch::*};
use crate::operations::events::*;

struct Incoming {
    kind: Kind,
    inspection: Inspection<u8>,
    current: Cell<bool>,
    expire: bool,
    inspecting: Rc<crate::test_support::Gate>,
}

impl Incoming {
    fn watch(inspection: Inspection<u8>) -> Self {
        Self {
            kind: Kind::Watch,
            inspection,
            current: Cell::new(true),
            expire: false,
            inspecting: Default::default(),
        }
    }
}

impl Source for Incoming {
    type Error = &'static str;
    type File = u8;
    fn kind(&self) -> Result<Kind> {
        Ok(self.kind)
    }
    fn current(&self) -> Result<bool> {
        Ok(self.current.get())
    }
    fn path(&self) -> Result<String> {
        Ok("new.md".into())
    }
    fn file(&self) -> u8 {
        7
    }
    fn rename(&self) -> Result<Rename<u8>> {
        Ok(Rename {
            old_path: "old.md".into(),
            from_included: true,
            file: Some(self.file()),
        })
    }
    async fn inspect(&self) -> Result<Inspection<u8>> {
        self.inspecting.wait().await;
        assert!(self.current.get());
        self.current.set(!self.expire);
        Ok(self.inspection)
    }
}

impl EventHost for Rc<Host> {
    type File = u8;
    async fn observe(
        &self,
        _: &Attachment<()>,
        path: String,
        change: Change,
        file: Option<u8>,
        _: &dyn Fn() -> Result<()>,
    ) -> Result<Outcome> {
        assert_eq!(path, "new.md");
        let (operation, old_path) = match change {
            Change::Delete => {
                assert_eq!(file, None);
                self.events.borrow_mut().push("delete");
                return Ok(Outcome {
                    decision: Decision::UntrackedDelete,
                    operation: "delete",
                    path,
                    old_path: None,
                });
            }
            Change::Rename {
                old_path,
                from_included,
                has_file,
            } => {
                assert!(from_included && has_file);
                ("rename", Some(old_path))
            }
            Change::Modify => ("modify", None),
            Change::Create => ("create", None),
        };
        assert_eq!(file, Some(7));
        self.events.borrow_mut().push(operation);
        Ok(Outcome {
            decision: Decision::Queued,
            operation,
            path,
            old_path,
        })
    }
    fn record(&self, event: &QueuedEvent<'_>) -> Result<()> {
        let value = serde_json::to_value(event).unwrap();
        assert!(value.get("decision").is_none());
        assert_eq!(value["type"], "local_file_queued");
        assert_eq!(value["source"], "event");
        assert_eq!(value["path"], "new.md");
        if value["operation"] == "rename" {
            assert_eq!(value["oldPath"], "old.md");
        }
        self.events.borrow_mut().push("record");
        if self.detach_on_record.get() {
            self.ops.change_store();
        }
        Ok(())
    }
    fn notify(&self) -> Result<()> {
        self.events.borrow_mut().push("notify");
        Ok(())
    }
}

#[test]
fn watcher_only_reports_changes_that_were_queued() {
    let host = Rc::new(Host::default());
    let watch = |inspection| {
        submit(host.clone(), Incoming::watch(inspection))
            .unwrap()
            .now_or_never()
            .unwrap()
    };
    assert_eq!(watch(Inspection::Ignore), Ok("ignored"));
    assert_eq!(watch(Inspection::Missing), Ok("untracked-delete"));
    assert_eq!(watch(Inspection::File(7)), Ok("queued"));
    assert_eq!(
        host.events.take(),
        [
            "recover", "activity", "recover", "activity", "delete", "recover", "activity",
            "modify", "record", "notify"
        ]
    );
}

#[test]
fn watcher_that_expires_during_inspection_never_opens_the_file() {
    let host = Rc::new(Host::default());
    let mut event = Incoming::watch(Inspection::File(7));
    event.expire = true;
    let work = submit(host.clone(), event).unwrap();
    assert_eq!(work.now_or_never(), Some(Ok("ignored")));
    assert_eq!(host.events.take(), ["recover", "activity"]);
}

#[test]
fn rename_claims_the_original_before_recovery() {
    let host = Rc::new(Host::default());
    let event = Incoming {
        kind: Kind::Rename,
        ..Incoming::watch(Inspection::Ignore)
    };
    let work = submit(host.clone(), event).unwrap();
    assert_eq!(work.now_or_never(), Some(Ok("queued")));
    assert_eq!(
        host.events.take(),
        ["activity", "rename", "record", "notify", "recover"]
    );
}

#[test]
fn diagnostic_callback_cannot_notify_a_replacement_store() {
    let host = Rc::new(Host::default());
    host.detach_on_record.set(true);
    let work = submit(host.clone(), Incoming::watch(Inspection::File(7))).unwrap();
    assert_eq!(work.now_or_never(), Some(Err("store changed")));
    assert_eq!(
        host.events.take(),
        ["recover", "activity", "modify", "record"]
    );
}

#[test]
fn replacing_the_store_rejects_both_inspecting_and_queued_events_before_observation() {
    let host = Rc::new(Host::default());
    let watching = Incoming::watch(Inspection::File(7));
    let gate = watching.inspecting.clone();
    gate.close();
    let mut first = Box::pin(submit(host.clone(), watching).unwrap());
    assert!(first.as_mut().now_or_never().is_none());
    assert_eq!(host.events.take(), ["recover", "activity"]);
    let queued = Incoming {
        kind: Kind::Modify,
        ..Incoming::watch(Inspection::Ignore)
    };
    let mut second = Box::pin(submit(host.clone(), queued).unwrap());
    assert!(second.as_mut().now_or_never().is_none());
    host.ops.change_store();
    gate.open();
    assert_eq!(first.now_or_never(), Some(Err("store changed")));
    assert_eq!(second.now_or_never(), Some(Err("store changed")));
    assert!(host.events.borrow().is_empty());
}

#[test]
fn shutdown_rejects_late_events_before_inspection_even_while_draining() {
    let host = Rc::new(Host::default());
    let shutdown = host
        .ops
        .scheduler
        .shutdown(|| async { Ok::<_, &'static str>(()) }, async || Ok(()));
    let reject = || {
        let result = submit(host.clone(), Incoming::watch(Inspection::File(7)));
        assert_eq!(result.err(), Some("Sync runtime is disposed."));
        assert!(host.events.borrow().is_empty());
    };
    reject();
    assert_eq!(shutdown.now_or_never(), Some(Ok(())));
    reject();
}
