//! Explicit settings restore can precede the next scan. It must not acknowledge unrelated edits.
use super::{Session, queue::Queue, session::Scope};
use crate::{
    execution::selection::PullStore,
    session::{LocalHost, RulesHost},
};
use std::collections::BTreeSet;
use sync_resources::transfer::Direction;
use sync_rules::{ConfigPath, PathRules};
use sync_vault_store::{ScanFields, Tables};

pub async fn reapply_settings<R: Session>(run: &R, socket: &R::Socket) -> Result<usize, R::Error> {
    let (scope, bound) = Scope::attach(run, socket, "settings restore")?;
    let files = &scope.policy.host;
    let rules = files.current_rules()?;
    if !rules.rules.vault_config_rules.enabled {
        return Ok(0);
    }
    scope.check_files()?;
    files.replay_files(&bound).await?;
    scope.check_files()?;
    let ids = candidates(&bound.store, &rules.rules).await?;
    if ids.is_empty() {
        scope.check()?;
        return Ok(0);
    }
    let (vault, host) = scope.open(Direction::Download).await?;
    let queue = Queue {
        read_only: false,
        schedule: None,
        events: run.runtime().event_gate(),
        blocks: bound.blocks(host, vault),
        store: &bound.store,
        selection: scope.policy.selection(),
        check: &|| scope.check(),
        report: &|_| Ok(()),
    };
    queue.restore_settings(&ids, false).await
}

async fn candidates<T: PullStore>(store: &T, rules: &PathRules) -> Result<Vec<String>, T::Error> {
    let mut ids = BTreeSet::new();
    // The explicit restore can run on every category change. Project only
    // unresolved identities and leave installed settings to incremental pull.
    let candidates = store
        .tables()
        .scan(ScanFields::Reconcile, |r| {
            if !r.remote_known
                || r.is_dirty()
                || (r.local_known
                    && r.local_deleted == r.remote_deleted
                    && r.local_hash == r.remote_hash
                    && r.local_v3 == r.remote_v3
                    && r.local_blob_id == r.remote_blob_id
                    && r.local_path == r.remote_path)
                || r.remote_deleted && !r.local_known
            {
                return None;
            }
            Some((r.entry_id.clone(), r.remote_path.clone()?))
        })
        .await
        .map_err(Into::into)?;
    for (id, path) in candidates {
        if rules.config_path(&path) == ConfigPath::Enabled {
            ids.insert(id);
        }
    }
    for marker in store.markers().await? {
        if rules.config_path(&marker.path) == ConfigPath::Enabled {
            ids.insert(marker.entry_id);
        }
    }
    Ok(ids.into_iter().collect())
}
