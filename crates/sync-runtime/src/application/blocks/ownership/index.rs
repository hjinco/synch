//! Only a joint publication needs a closed component. Keep single-file CAS
//! checks on their direct names, even in the middle of a long move chain.
//! The caller holds every group lock. A new owner outside that group
//! invalidates the plan rather than expanding the write set under the lock.
use super::*;
use std::collections::BTreeMap;
use sync_core::{
    planner::{
        Planner,
        index::{Component, Key, Names},
    },
    scheduler::pages::PAGE,
};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::application::blocks) async fn owns_group<'s>(
        &self,
        states: impl Iterator<Item = &'s StateRow>,
    ) -> Result<bool, H::Error> {
        Ok(self.owned_component(states).await?.is_some())
    }

    pub(in crate::application::blocks) async fn owned_component<'s>(
        &self,
        states: impl Iterator<Item = &'s StateRow>,
    ) -> Result<Option<Component<&'s StateRow>>, H::Error> {
        let mut expected = BTreeMap::new();
        for state in states {
            if expected.insert(&state.entry_id, state).is_some()
                || state.local.as_ref().and_then(Row::live_path).is_none()
                || state
                    .remote
                    .as_ref()
                    .is_none_or(|r| r.deleted || r.path.is_none())
            {
                return Ok(None);
            }
        }
        let mut search = Planner::affected(
            expected.keys().map(|id| (*id).clone()),
            &[],
            |s: &&StateRow| Names {
                entry: &s.entry_id,
                local: s.local.as_ref().and_then(Row::live_path),
                remote: s.remote.as_ref().and_then(|r| r.path.as_deref()),
            },
        );
        // The listing and pending pages already gave us the ID lookups.
        // Feed those exact preimages, keeping only references in the planner.
        let initial: Vec<_> = search.next(expected.len()).cloned().collect();
        let seeds = expected.values().map(|s| vec![*s]).collect();
        let Ok(start) = search.observed(&initial, seeds) else {
            return Ok(None);
        };
        search = start;
        loop {
            let page: Vec<_> = search.next(PAGE).cloned().collect();
            if page.is_empty() {
                break;
            }
            let reads = page
                .iter()
                .map(|key| match key {
                    Key::Local(name) => Lookup::LocalPath(name.clone()),
                    Key::Remote(name) => Lookup::RemotePath(name.clone()),
                    Key::Entry(_) => unreachable!("group IDs were already supplied"),
                })
                .collect();
            let mut verified = Vec::with_capacity(page.len());
            for rows in self.read_owners(reads).await? {
                let [row] = rows.as_slice() else {
                    return Ok(None);
                };
                let Some(&original) = expected.get(&row.entry_id) else {
                    return Ok(None);
                };
                if row.state() != *original || row.dirty != original.dirty.is_some() {
                    return Ok(None);
                }
                verified.push(vec![original]);
            }
            self.check_generation()?;
            let Ok(next) = search.observed(&page, verified) else {
                return Ok(None);
            };
            search = next;
        }
        Ok(search.finish().ok())
    }
}
