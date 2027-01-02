use super::{FileHost, FileOperation};
/// The store and path locks captured in one turn, before consulting host callbacks.
/// Detaching even the same store invalidates this handle's authority to write.
#[derive(Clone)]
pub struct Attachment<T> {
    pub(crate) store: T,
    pub(crate) state: crate::execution::coordinator::Coordinator,
    pub(crate) watch: crate::driver::StoreWatch,
}

impl<T: Clone> Attachment<T> {
    /// Keep the original store, lock state and authority. A new recording
    /// interval may start between two deliveries on the same connection.
    pub(crate) fn with_trace(&self, scope: sync_trace::Scope) -> Self {
        Self {
            store: self.store.clone(),
            state: self.state.clone().with_trace(scope),
            watch: self.watch.clone(),
        }
    }
}

impl<T> Attachment<T> {
    pub(crate) fn file_operation<H: FileHost>(
        &self,
        host: &H,
        phase: &str,
    ) -> Result<FileOperation<H>, H::Error>
    where
        T: crate::SessionStore<Error = H::Error>,
    {
        self.files_at(host, host.session_state().file_version(), phase)
    }

    /// Bind an admission made before a queued socket handshake. Reading host settings
    /// can synchronously replace the store or invalidate the selection.
    pub(crate) fn files_at<H: FileHost>(
        &self,
        host: &H,
        version: super::FileVersion,
        phase: &str,
    ) -> Result<FileOperation<H>, H::Error>
    where
        T: crate::SessionStore<Error = H::Error>,
    {
        self.watch.check(|| host.store_changed(phase))?;
        version.check_host(host, phase)?;
        let operation = FileOperation::at_version(host, version, self.store.deferred());
        operation.check(phase)?;
        Ok(operation)
    }
}
