use crate::{
    coordinator::{self, Coordinator, Resources, Store},
    mutation::Row,
    rules::{PathRules, portable},
};
use std::{cell::Cell, rc::Rc};

// A scan replaces the entire set. A restore queued behind another scan must
// never acknowledge entries from the newer scan, even if the IDs match.
#[derive(Default)]
pub struct Candidates(std::cell::RefCell<Vec<(String, String)>>);

impl Candidates {
    pub fn new(entries: Vec<(String, String)>) -> Rc<Self> {
        Rc::new(Self(entries.into()))
    }

    pub fn is_empty(&self) -> bool {
        self.0.borrow().is_empty()
    }

    pub fn pending(&self, rules: &PathRules) -> bool {
        self.0
            .borrow()
            .iter()
            .any(|(_, path)| rules.select(path, false).prefer_remote)
    }

    pub async fn restore<E>(
        &self,
        rules: &PathRules,
        apply: impl AsyncFnOnce(Vec<String>) -> Result<(), E>,
    ) -> Result<(), E> {
        let ids: Vec<_> = self
            .0
            .borrow()
            .iter()
            .filter(|(_, path)| rules.select(path, false).prefer_remote)
            .map(|(id, _)| id.clone())
            .collect();
        if !ids.is_empty() {
            let done: std::collections::HashSet<_> = ids.iter().cloned().collect();
            apply(ids).await?;
            self.0.borrow_mut().retain(|(id, _)| !done.contains(id));
        }
        Ok(())
    }
}

#[allow(async_fn_in_trait)]
pub trait Vault {
    type Owners: Store;
    type Content;
    fn owners(&self) -> &Self::Owners;
    fn rules(&self) -> Result<Rc<PathRules>, Error<Self>>;
    async fn list(&self) -> Result<Vec<(String, Option<String>)>, Error<Self>>;
    async fn remote(&self, id: &str) -> Result<Option<Row>, Error<Self>>;
    async fn dirty(&self, id: &str) -> Result<bool, Error<Self>>;
    async fn local(&self, id: &str) -> Result<Option<Row>, Error<Self>>;
    async fn current(&self, id: &str) -> Result<Option<Row>, Error<Self>>;
    async fn download(&self, row: &Row) -> Result<Self::Content, Error<Self>>;
    async fn install(
        &self,
        row: Row,
        content: Option<Self::Content>,
        only_if_absent: bool,
    ) -> Result<bool, Error<Self>>;
}

type Error<V> = <<V as Vault>::Owners as Store>::Error;

fn allowed(rules: &PathRules, path: &str) -> bool {
    portable(path) && rules.vault_config_rules.includes(path, &rules.config_dir)
}

pub async fn apply<V: Vault>(
    state: &Coordinator,
    vault: &V,
    canceled: Option<Vec<String>>,
) -> Result<usize, Error<V>> {
    let rules = vault.rules()?;
    if !rules.vault_config_rules.enabled {
        return Ok(0);
    }
    let automatic = canceled.is_some();
    let ids = match canceled {
        Some(ids) => ids,
        None => vault
            .list()
            .await?
            .into_iter()
            .filter(|(_, path)| path.as_deref().is_some_and(|p| allowed(&rules, p)))
            .map(|(id, _)| id)
            .collect(),
    };
    let mut applied = 0;
    for id in ids {
        let writing = Cell::new(false);
        applied += usize::from(
            coordinator::retry(
                async || restore(state, vault, &id, automatic, &writing).await,
                |e| !writing.get() && vault.owners().changed(e),
            )
            .await?,
        );
    }
    Ok(applied)
}

async fn restore<V: Vault>(
    state: &Coordinator,
    vault: &V,
    id: &str,
    automatic: bool,
    writing: &Cell<bool>,
) -> Result<bool, Error<V>> {
    let watch = state.watch();
    let Some(mut remote) = vault.remote(id).await? else {
        return Ok(false);
    };
    let Some(path) = remote.path.as_deref() else {
        return Ok(false);
    };
    if !allowed(vault.rules()?.as_ref(), path) || vault.dirty(id).await? {
        return Ok(false);
    }
    let local = vault.local(id).await?;
    let missing = local.as_ref().is_some_and(|r| r.deleted);
    if automatic && (!missing || remote.deleted) {
        return Ok(false);
    }
    if local.is_some()
        && let Some(current) = vault.current(id).await?
        && missing == remote.deleted
        && current.revision == remote.revision
        && current.blob_id == remote.blob_id
        && current.hash == remote.hash
    {
        return Ok(false);
    }
    let content = if remote.deleted {
        remote.blob_id = None;
        None
    } else {
        if remote.blob_id.as_deref().is_none_or(str::is_empty) {
            return Ok(false);
        }
        Some(vault.download(&remote).await?)
    };
    let _guard = watch
        .request(Resources {
            entries: vec![id.into()],
            paths: vec![path.into()],
        })
        .resolve(vault.owners())
        .await?;
    if !allowed(vault.rules()?.as_ref(), path) {
        return Ok(false);
    }
    remote.local_mtime = None;
    remote.local_size = None;
    writing.set(true);
    vault.install(remote, content, missing).await
}
