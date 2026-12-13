use crate::{
    blob::Verified,
    coordinator::{self, Coordinator, Resources, Store},
    mutation::Row,
    rules::{PathRules, portable},
    store::{EntryRow, Op, Query, RemoteBlob, RemoteWrites},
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
    type Bytes;
    type Tables: RemoteWrites<Bytes = Self::Bytes, Error = Error<Self>>;
    fn tables(&self) -> &Self::Tables;
    fn now(&self) -> f64;
    fn invalid(message: &'static str) -> Error<Self>;
    fn owners(&self) -> &Self::Owners;
    fn rules(&self) -> Result<Rc<PathRules>, Error<Self>>;
    async fn query<T: serde::de::DeserializeOwned>(&self, query: Query) -> Result<T, Error<Self>>;
    async fn remotes(&self) -> Result<Vec<Row>, Error<Self>> {
        self.query(Query::Remotes).await
    }
    async fn download(
        &self,
        row: &EntryRow,
        blob: &str,
    ) -> Result<Verified<Self::Bytes>, Error<Self>>;
    fn event_gate(&self) -> Result<&crate::local::events::EventGate, Error<Self>>;
    async fn remove(&self, path: &str) -> Result<(), Error<Self>>;
    async fn create(&self, path: &str, bytes: &Self::Bytes) -> Result<bool, Error<Self>>;
    async fn write(&self, path: &str, bytes: &Self::Bytes) -> Result<(), Error<Self>>;
}

type Error<V> = <<V as Vault>::Owners as Store>::Error;

fn allowed(rules: &PathRules, path: &str) -> bool {
    portable(path) && rules.vault_config_rules.includes(path, &rules.config_dir)
}

pub(crate) async fn apply<V: Vault>(
    state: &Coordinator,
    vault: &V,
    canceled: Option<Vec<String>>,
    check: impl Fn() -> Result<(), Error<V>>,
) -> Result<usize, Error<V>> {
    let rules = vault.rules()?;
    if !rules.vault_config_rules.enabled {
        return Ok(0);
    }
    let automatic = canceled.is_some();
    let ids = match canceled {
        Some(ids) => ids,
        None => vault
            .remotes()
            .await?
            .into_iter()
            .filter(|row| {
                row.path
                    .as_deref()
                    .is_some_and(|path| allowed(&rules, path))
            })
            .map(|row| row.entry_id)
            .collect(),
    };
    let mut applied = 0;
    for id in ids {
        let writing = Cell::new(false);
        applied += usize::from(
            coordinator::retry(
                async || restore(state, vault, &id, automatic, &writing, &check).await,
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
    check: &impl Fn() -> Result<(), Error<V>>,
) -> Result<bool, Error<V>> {
    let watch = state.watch();
    let Some(mut remote) = vault
        .query::<Option<EntryRow>>(Query::Remote(id.into()))
        .await?
    else {
        return Ok(false);
    };
    let Some(path) = remote.path.as_deref() else {
        return Ok(false);
    };
    if !allowed(vault.rules()?.as_ref(), path)
        || vault
            .query::<Option<serde::de::IgnoredAny>>(Query::Dirty(id.into()))
            .await?
            .is_some()
    {
        return Ok(false);
    }
    let local = vault.query::<Option<Row>>(Query::Local(id.into())).await?;
    let missing = local.as_ref().is_some_and(|r| r.deleted);
    if automatic && (!missing || remote.deleted) {
        return Ok(false);
    }
    if local.is_some()
        && let Some(current) = vault.query::<Option<Row>>(Query::Entry(id.into())).await?
        && missing == remote.deleted
        && current.revision == Some(remote.revision)
        && current.blob_id == remote.blob_id
        && current.hash == remote.hash
    {
        return Ok(false);
    }
    let content = if remote.deleted {
        remote.blob_id = None;
        None
    } else {
        let Some(blob) = remote.blob_id.as_deref().filter(|id| !id.is_empty()) else {
            return Ok(false);
        };
        check()?;
        Some((blob, vault.download(&remote, blob).await?))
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
    // Keep suppression through the commit, which takes ownership of the remote row.
    let held_path = path.to_owned();
    check()?;
    let _events = vault.event_gate()?.hold([held_path.as_str()]);
    check()?;
    let blob = match content {
        None => {
            vault.remove(path).await?;
            None
        }
        Some((blob_id, file)) => {
            if missing {
                if !vault.create(path, &file.bytes).await? {
                    return Ok(false);
                }
            } else {
                vault.write(path, &file.bytes).await?;
            }
            file.ciphertext.map(|bytes| RemoteBlob {
                blob_id: blob_id.into(),
                hash: file.hash,
                entry_id: remote.entry_id.clone(),
                bytes,
                cached_at: vault.now(),
            })
        }
    };
    let op = Op::Upsert {
        entry: remote,
        local_path: None,
        with_blob: blob.is_some(),
    };
    if !vault.tables().commit_remote(op, Rc::from([blob])).await? {
        return Err(V::invalid("Could not save restored vault config"));
    }
    Ok(true)
}
