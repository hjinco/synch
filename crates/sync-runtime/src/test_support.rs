mod crypto;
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
