mod crypto;
mod decisions;
pub(crate) mod faults;
pub(crate) mod sync;
pub(crate) mod writer;
pub(crate) use crypto::TestCrypto;

use std::{
    cell::RefCell,
    future::poll_fn,
    task::{Poll, Waker},
};

/// Suspend a host operation until the test explicitly lets its waiters proceed.
#[derive(Default)]
pub(crate) struct Gate(RefCell<Option<Vec<Waker>>>);
impl Gate {
    pub(crate) fn close(&self) {
        self.0.replace(Some(vec![]));
    }
    pub(crate) fn open(&self) {
        if let Some(waiters) = self.0.take() {
            for w in waiters {
                w.wake()
            }
        }
    }
    pub(crate) async fn wait(&self) {
        poll_fn(|cx| match self.0.borrow_mut().as_mut() {
            Some(waiters) => {
                if !waiters.iter().any(|w| w.will_wake(cx.waker())) {
                    waiters.push(cx.waker().clone());
                }
                Poll::Pending
            }
            None => Poll::Ready(()),
        })
        .await
    }
}

use crate::rules::{ConfigRules, FileRules, PathRules};
pub(crate) fn rules(enabled: bool) -> PathRules {
    PathRules {
        config_dir: ".obsidian".into(),
        file_rules: FileRules {
            include_images: false,
            include_audio: false,
            include_videos: false,
            include_pdf: false,
            include_other_files: false,
            excluded_folders: vec![],
            included_hidden_folders: vec![],
        },
        vault_config_rules: ConfigRules {
            enabled,
            main_settings: true,
            appearance: false,
            themes_and_snippets: true,
            hotkeys: false,
            core_plugin_list: false,
            core_plugin_data: false,
            community_plugin_list: false,
            community_plugin_files: false,
            community_plugin_data: false,
        },
    }
}

/// Require a synchronous fixture to finish on its first poll. Tests with
/// gates or cooperating tasks should poll explicitly or use `run_ready`.
#[track_caller]
pub(crate) fn run_immediate<T>(work: impl Future<Output = T>) -> T {
    use futures_util::FutureExt;
    work.now_or_never().expect("fixture unexpectedly suspended")
}

/// Drive cooperating in-memory tasks until completion. No external executor
/// can wake them once a poll returns without scheduling another turn.
pub(crate) fn run_ready<T>(work: impl Future<Output = T>) -> T {
    use std::{
        pin::pin,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Wake},
    };
    struct Ready(AtomicBool);
    impl Wake for Ready {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::Relaxed)
        }
    }
    let ready = Arc::new(Ready(AtomicBool::new(false)));
    let waker = Waker::from(ready.clone());
    let mut work = pin!(work);
    loop {
        if let Poll::Ready(value) = work.as_mut().poll(&mut Context::from_waker(&waker)) {
            return value;
        }
        assert!(ready.0.swap(false, Ordering::Relaxed), "no runnable tasks");
    }
}
