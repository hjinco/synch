use super::{
    payload::{Host, Payloads},
    *,
};
use std::{cell::OnceCell, rc::Rc};
use sync_content::blob::WorkingBytes;

/// Authorization precedes content access. A metadata-only pull need not open
/// a cipher or allocate slots. Releasing a failed slot must never open either.
pub(crate) struct PullContent<H: Host> {
    vault: OnceCell<String>,
    payloads: OnceCell<Rc<Payloads<H>>>,
}

impl<H: Host> Default for PullContent<H> {
    fn default() -> Self {
        Self {
            vault: OnceCell::new(),
            payloads: OnceCell::new(),
        }
    }
}

impl<H: Host> PullContent<H> {
    pub fn authorize(&self, vault: String) -> Result<(), H::Error> {
        self.vault
            .set(vault)
            .map_err(|_| H::invalid("Pull already authorized"))
    }
}

pub(crate) trait ContentSource: PathFilter {
    type Host: Host<Error = Self::Error>;
    fn content_state(&self) -> &PullContent<Self::Host>;
    fn open_content(&self, vault: String) -> Result<Self::Host, Self::Error>;

    fn payloads(&self) -> Result<&Rc<Payloads<Self::Host>>, Self::Error> {
        let state = self.content_state();
        if let Some(payloads) = state.payloads.get() {
            return Ok(payloads);
        }
        let vault = state
            .vault
            .get()
            .ok_or_else(|| Self::Host::invalid("Pull is not authorized."))?;
        let host = self.open_content(vault.clone())?;
        Ok(state.payloads.get_or_init(|| Rc::new(Payloads::new(host))))
    }
}

impl<S: ContentSource> PayloadIo for S {
    fn bulk_window(&self) -> Result<Option<u64>, Self::Error> {
        Ok(self.payloads()?.host.bulk_window())
    }
    async fn snapshot_sizes(&self, paths: &[String]) -> Result<Option<SnapshotSizes>, Self::Error> {
        use sync_vault_io::VaultContent;
        let host = &self.payloads()?.host;
        if !host.uses_snapshot() {
            return Ok(None);
        }
        let mut sizes = SnapshotSizes::default();
        for path in paths {
            if host.exists(path).await? {
                let size = host.size(path).await?;
                if !sync_platform::is_safe_size(size) || size > u32::MAX as f64 {
                    return Err(S::Host::invalid("Invalid local snapshot size"));
                }
                sizes.total += size;
                sizes.largest = sizes.largest.max(size);
            }
        }
        Ok(Some(sizes))
    }
    async fn reserve_snapshot(
        &self,
        slot: usize,
        bytes: WorkingBytes,
        verification_limit: u32,
    ) -> Result<(), Self::Error> {
        let payloads = self.payloads()?;
        let grant = payloads.host.reserve_snapshot(bytes.0).await?;
        payloads.open_slot(slot, grant, Some(verification_limit));
        Ok(())
    }
    async fn estimate(
        &self,
        downloads: WorkingBytes,
        paths: &[String],
    ) -> Result<WorkingBytes, Self::Error> {
        self.payloads()?.estimate(downloads, paths).await
    }
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, Self::Error> {
        self.payloads()?.hash(slot, path).await
    }
    async fn content(
        &self,
        slot: usize,
        request: &Download<'_>,
        check: Check<'_, Self::Error>,
    ) -> Result<(), Self::Error> {
        self.payloads()?.content(slot, request, check).await
    }
    async fn copy(
        &self,
        slot: usize,
        path: &str,
        destination: &str,
    ) -> Result<String, Self::Error> {
        self.payloads()?.copy(slot, path, destination).await
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, Self::Error> {
        self.payloads()?.merge(slot, id, pending, base).await
    }
    async fn reserve(&self, slot: usize, bytes: WorkingBytes) -> Result<(), Self::Error> {
        self.payloads()?.reserve(slot, bytes).await
    }
    fn release(&self, slot: usize) {
        if let Some(content) = self.content_state().payloads.get() {
            content.release(slot);
        }
    }
}
