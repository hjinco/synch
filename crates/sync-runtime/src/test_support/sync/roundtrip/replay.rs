//! Exercise the same deferred journal opening as the native and Wasm hosts.
use super::*;
use crate::{
    application::JournalSource,
    operations::{FileHost, FileOperation},
};

#[derive(Clone)]
pub(super) struct Host(pub(super) Rc<SyncRuntime<Rc<replica::Server>, Rc<Vault>>>);

impl Runtime for Host {
    type Error = String;
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>> {
        Ok(selection::DeviceRules::RegularFiles.build())
    }
    fn changed(&self) -> String {
        "rules changed".into()
    }
    fn store_changed(&self, _: &str) -> String {
        "store changed".into()
    }
    async fn restore(&self, _: Option<Vec<String>>) -> Result<usize> {
        unreachable!()
    }
}
impl FileHost for Host {
    type Resolver = ();
    fn operations(&self) -> &operations::Operations {
        &self.0.core
    }
    fn resolver(&self) -> Option<()> {
        None
    }
    async fn resolve(_: (), _: &str) -> Result<String> {
        unreachable!()
    }
}

struct Journal<F>(F);
impl<F: FnOnce() + 'static> JournalSource<Host> for Journal<F> {
    type Store = Rc<Vault>;
    fn owners(_: &Host, store: &Self::Store) -> impl coordinator::Store<Error = String> {
        Owners(store.as_ref())
    }
    fn open<'a>(
        self,
        store: &'a Self::Store,
        _: &'a FileOperation<Host>,
        check: Check<'a, String>,
    ) -> Result<impl crate::recovery::host::Host<Error = String> + 'a> {
        (self.0)();
        Ok(store.disk.journal_host(check))
    }
}

#[test]
fn replay_opens_only_for_admitted_work_and_retries_after_failure() {
    let (mut device, _) = pair();
    let host = Host(device.engine.clone());
    let operation = FileOperation::new(&host, true);
    let opens = Rc::new(Cell::new(0));
    let state = device.engine.coordinator().unwrap();
    let replay = || {
        let count = opens.clone();
        device.session.replay_writes(
            &operation,
            Journal(move || count.set(count.get() + 1)),
            device.vault.clone(),
            state.clone(),
        )
    };
    device.disk().fail.interrupt_restore.set(true);
    assert!(replay().now_or_never().is_none());
    assert_eq!(opens.get(), 0);
    assert_eq!(device.executor.run(replay()), Err("interrupted".into()));
    assert_eq!(opens.get(), 1);
    device.executor.run(replay()).unwrap();
    assert_eq!(opens.get(), 2);
    device.executor.run(replay()).unwrap();
    assert_eq!(opens.get(), 2);
    device.session.invalidate_replay(&operation);
    device.executor.run(replay()).unwrap();
    assert_eq!(opens.get(), 3);
    host.0.core.invalidate();
    assert_eq!(device.executor.run(replay()), Err("rules changed".into()));
    assert_eq!(opens.get(), 3);
}

#[test]
fn invalidation_while_opening_the_journal_stops_before_restoring_files() {
    let (mut device, _) = pair();
    let host = Host(device.engine.clone());
    let operation = FileOperation::new(&host, true);
    let engine = device.engine.clone();
    let replay = device.session.replay_writes(
        &operation,
        Journal(move || engine.core.invalidate()),
        device.vault.clone(),
        device.engine.coordinator().unwrap(),
    );
    assert_eq!(device.executor.run(replay), Err("rules changed".into()));
    assert_eq!(device.disk().trace.restore_attempts.get(), 0);
}

#[test]
fn local_replay_rejects_a_reopened_store_before_opening_the_journal() {
    let (mut device, _) = pair();
    let host = Host(device.engine.clone());
    let old = device.engine.attached().unwrap();
    let store = device.engine.detach_store().unwrap();
    device.engine.set_store(store, Default::default());
    let stale = device.session.replay_local(
        &host,
        &old,
        Journal(|| panic!("opened a journal for a stale attachment")),
    );
    assert_eq!(device.executor.run(stale), Err("store changed".into()));
    let current = device.engine.attached().unwrap();
    let opened = Rc::new(Cell::new(false));
    let observed = opened.clone();
    let replay = device
        .session
        .replay_local(&host, &current, Journal(move || observed.set(true)));
    device.executor.run(replay).unwrap();
    assert!(opened.get());
}
