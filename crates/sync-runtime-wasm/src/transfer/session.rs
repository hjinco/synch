//! Open transfer I/O through the host associated with this runtime.
use crate::{
    connection::{Io, Socket},
    runtime::Engine,
    session::Run,
    store::Store,
};
use std::rc::Rc;
use sync_runtime::{ports::TransferHost, runtime::activity, session::FileOperation, transfer::v2};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
}

impl TransferHost for Run {
    type Store = Store;
    type Files<'a> = Self;

    fn runtime(&self) -> &Rc<Engine> {
        &self.engine
    }
    fn files(&self) -> Self {
        self.clone()
    }
    fn progress(&self) -> &impl activity::Host<Self::Store, Error = JsValue> {
        &self.app
    }
    async fn quota_exceeded(&self) -> Result<(), JsValue> {
        self.notify_quota().await
    }
    fn stale_revision(&self) -> JsValue {
        self.io.stale()
    }
}
impl v2::LegacyHost for Run {
    type Workspace = crate::pull::Io;
    fn pull_workspace(
        &self,
        store: Self::Store,
        policy: FileOperation<Self::Files<'_>>,
        socket: &Socket,
        activity: u64,
    ) -> (impl std::borrow::Borrow<Self::Workspace>, v2::pull::Options) {
        self.open_pull(store, policy, socket, activity)
    }
    fn upload_workers(&self) -> Option<usize> {
        let io: &crate::push::PushHost = self.vault.as_ref();
        io.workers()
    }
    async fn upload_vault(&self) -> Result<String, JsValue> {
        let blobs: &crate::blob::BlobFetch = self.vault.as_ref();
        blobs.vault_id("upload").await
    }
    fn open_upload<'a>(
        &'a self,
        socket: &'a Socket,
        upload: v2::Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl v2::push::Host<Error = JsValue> + 'a, JsValue> {
        let io: &crate::push::PushHost = self.vault.as_ref();
        io.open(self, socket, upload)
    }
}
