use super::{RulesHost, SessionState};
use crate::execution::selection::SelectionCheck;
use sync_resources::transfer::Direction;
use sync_rules::{ConfigPath, Exclusion, Selection};

#[allow(async_fn_in_trait)]
pub trait FileHost: RulesHost + Clone {
    type Resolver;
    fn session_state(&self) -> &SessionState;
    fn resolver(&self) -> Option<Self::Resolver>;
    async fn resolve(resolver: Self::Resolver, path: &str) -> Result<String, Self::Error>;
}

/// A store attachment stays fixed throughout an operation. Settings are read
/// live, but invalidation also cancels work already prepared under older rules.
#[derive(Clone)]
pub struct FileOperation<H> {
    pub host: H,
    pub(super) version: super::FileVersion,
    deferred: bool,
}

impl<H: FileHost> FileOperation<H> {
    #[cfg(test)]
    pub(crate) fn new(host: &H, deferred: bool) -> Self {
        Self::at_version(host, host.session_state().file_version(), deferred)
    }
    pub(crate) fn at_version(host: &H, version: super::FileVersion, deferred: bool) -> Self {
        Self {
            host: host.clone(),
            version,
            deferred,
        }
    }

    pub(crate) fn tracks_deferred(&self) -> bool {
        self.deferred
    }

    pub(crate) fn selection(&self) -> SelectionCheck<(u64, u32)> {
        // Before the first explicit invalidation the host may change rules silently.
        let key = (self.version.rules != 0).then_some((self.version.epoch, self.version.rules));
        self.host.session_state().selection.begin(key)
    }

    pub fn select(&self, path: &str, deleted: bool) -> Result<Selection, H::Error> {
        Ok(self.host.current_rules()?.rules.select(path, deleted))
    }

    pub fn config_path(&self, path: &str) -> Result<ConfigPath, H::Error> {
        Ok(self.host.current_rules()?.rules.config_path(path))
    }

    pub fn check_block(&self, path: &str, direction: Direction) -> Result<(), H::Error> {
        let selection = self.select(path, false)?;
        if !selection.included
            || (direction == Direction::Download && !selection.accept_remote)
            || matches!(
                self.config_path(path)?,
                ConfigPath::Disabled | ConfigPath::Private
            )
        {
            return Err(self.host.changed());
        }
        if direction == Direction::Upload {
            self.upload(path)
        } else {
            self.check("block download")
        }
    }

    pub fn device(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.deferred && self.host.current_rules()?.rules.excluded_by_device(path))
    }

    pub(crate) fn excludes_upload(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self
            .host
            .current_rules()?
            .excludes_upload(path, self.deferred))
    }

    pub async fn alias(&self, name: &str) -> Result<Exclusion, H::Error> {
        let Some(resolve) = self.host.resolver() else {
            return Ok(Exclusion::Rule(false));
        };
        super::FileSelection::resolve_alias(
            name,
            || self.host.current_rules(),
            async || H::resolve(resolve, name).await,
        )
        .await
    }

    pub async fn excluded(&self, path: &str) -> Result<Exclusion, H::Error> {
        if self.device(path)? {
            return Ok(Exclusion::Rule(true));
        }
        self.alias(path).await
    }

    pub async fn excludes_recovery(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.excluded(path).await?.excluded() || !self.select(path, false)?.accept_remote)
    }

    pub fn check(&self, operation: &str) -> Result<(), H::Error> {
        self.version.check_host(&self.host, operation)
    }

    pub fn upload(&self, path: &str) -> Result<(), H::Error> {
        if self.excludes_upload(path)? {
            return Err(self.host.changed());
        }
        // Reading live settings can call back into the runtime.
        self.check("push")
    }

    pub(crate) async fn checked<T>(
        &self,
        operation: &str,
        work: impl AsyncFnOnce() -> Result<T, H::Error>,
    ) -> Result<T, H::Error> {
        self.check(operation)?;
        let value = work().await?;
        self.check(operation)?;
        Ok(value)
    }

    pub(crate) async fn prepare_push<V>(
        &self,
        authorize: impl AsyncFnOnce() -> Result<V, H::Error>,
        cursor: impl AsyncFnOnce() -> Result<u64, H::Error>,
    ) -> Result<(V, u64), H::Error> {
        let vault = self.checked("push", authorize).await?;
        let cursor = self.checked("push", cursor).await?;
        Ok((vault, cursor))
    }

    pub(crate) fn should_yield(&self, generation: u64) -> bool {
        self.host
            .session_state()
            .scheduler
            .schedule
            .borrow()
            .should_yield_push(generation)
    }
    pub(crate) fn check_attachment(&self) -> Result<(), H::Error> {
        self.host
            .session_state()
            .check_store(&self.host, self.version.epoch, "push")
    }
}

impl<H: FileHost> crate::local::reconcile::ScanRules<H::Error> for FileOperation<H> {
    fn managed_config(&self, path: &str) -> Result<bool, H::Error> {
        Ok(matches!(
            self.config_path(path)?,
            ConfigPath::Enabled | ConfigPath::Disabled
        ))
    }
    fn included(&self, path: &str) -> Result<bool, H::Error> {
        let rules = self.host.current_rules()?;
        Ok(rules.rules.included(path) && rules.rules.config_path(path) != ConfigPath::Private)
    }
    fn device(&self, path: &str) -> Result<bool, H::Error> {
        self.device(path)
    }
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion, H::Error> {
        self.alias(path).await
    }
}
