//! Vault lookups run under a single attachment watch, including presence reads.
use crate::{SessionStore, SyncRuntime, driver::connection::Socket, session::RulesHost};
use std::rc::Rc;

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn entry_id_for_path(&self, path: String) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            sync_vault_store::entry_id_for_path(store.tables(), path)
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::flatten)
    }

    /// Resolve open documents in display order. Missing or unreadable documents
    /// must not suppress presence for other panes.
    pub async fn presence_entry_ids(
        &self,
        host: &impl RulesHost<Error = S::Error>,
        paths: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, S::Error> {
        // Keep the active pane's slot even if the path is invalid or excluded.
        let mut result = vec![None; paths.len()];
        let Some(attachment) = self.attached() else {
            return Ok(result);
        };
        let rules = attachment.watch.call(T::changed, || host.current_rules())?;
        let (indices, paths): (Vec<_>, Vec<_>) = paths
            .into_iter()
            .enumerate()
            .filter_map(|(index, path)| {
                let path = path?;
                rules
                    .rules
                    .select(&path, false)
                    .included
                    .then_some((index, path))
            })
            .unzip();
        if paths.is_empty() {
            return Ok(result);
        }

        let tables = attachment.store.tables();
        let mut ids = Vec::with_capacity(paths.len());
        // Bound the number of full records decoded at once. The watch limit
        // applies to distinct IDs, so missing paths must not consume it.
        for batch in paths.chunks(100) {
            attachment.watch.check(T::changed)?;
            match sync_vault_store::entry_ids_for_paths(tables, batch).await {
                Ok(found) => ids.extend(found),
                Err(_) if batch.len() == 1 => ids.push(None),
                Err(_) => {
                    // A single malformed record can invalidate the entire batch.
                    for path in batch {
                        attachment.watch.check(T::changed)?;
                        let id = sync_vault_store::entry_id_for_path(tables, path.clone()).await;
                        ids.push(id.ok().flatten());
                    }
                }
            }
        }

        let current = attachment.watch.call(T::changed, || host.current_rules())?;
        let unchanged = Rc::ptr_eq(&rules, &current);
        for ((index, path), id) in indices.into_iter().zip(paths).zip(ids) {
            if unchanged || current.rules.select(&path, false).included {
                result[index] = id;
            }
        }
        Ok(result)
    }

    pub async fn path_for_entry(&self, id: String) -> Result<Option<String>, S::Error> {
        self.path_for_entry_if(id, |_| Ok(true)).await
    }

    /// The settings callback can itself replace the store. Check the attachment
    /// after filtering, just as we do after reading the entry.
    pub async fn path_for_entry_if(
        &self,
        id: String,
        include: impl FnOnce(&str) -> Result<bool, S::Error>,
    ) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            let path = sync_vault_store::path_for_entry(store.tables(), id)
                .await
                .map_err(Into::into)?;
            match path {
                Some(path) if include(&path)? => Ok(Some(path)),
                _ => Ok(None),
            }
        })
        .await
        .map(Option::flatten)
    }

    pub async fn has_pending_mutations(&self) -> Result<bool, S::Error> {
        self.read_attached(async |store| {
            sync_vault_store::has_pending(store.tables())
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::unwrap_or_default)
    }
}
