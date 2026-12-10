pub mod events;
pub mod read;
use crate::{
    mutation::{self, Row},
    rules,
};
use serde::Deserialize;

#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Stat {
    pub mtime: f64,
    pub size: f64,
}

impl Row {
    fn matches_stat(&self, stat: Stat) -> bool {
        self.local_mtime == Some(stat.mtime) && self.local_size == Some(stat.size)
    }

    pub fn live_hash(&self, path: &str) -> Option<&str> {
        if self.deleted || self.path.as_deref() != Some(path) {
            return None;
        }
        self.hash.as_deref()
    }

    pub fn cached_hash(&self, path: &str, stat: Stat) -> Option<&str> {
        self.live_hash(path)
            .filter(|hash| !hash.is_empty() && self.matches_stat(stat))
    }
}

pub(crate) fn server_backed(base: Option<&Row>) -> bool {
    base.and_then(|r| r.revision)
        .is_some_and(|revision| revision != 0)
}
pub(crate) fn requires_base(path: &str, base: Option<&Row>) -> bool {
    base.is_some_and(|r| {
        rules::requires_base(
            path,
            r.deleted,
            r.blob_id.as_ref().is_some_and(|id| !id.is_empty()),
        )
    })
}

#[cfg(test)]
mod tests;

pub(crate) fn refresh(mut row: Row, stat: Stat) -> Row {
    row.local_mtime = Some(stat.mtime);
    row.local_size = Some(stat.size);
    row
}

#[allow(async_fn_in_trait)]
pub trait Paths: mutation::Writer {
    async fn same(&self, a: &str, b: &str) -> Result<bool, Self::Error>;
    async fn decrypt(&self, pending: &mutation::Pending) -> Result<String, Self::Error>;
}

// Only aliases need the pending encrypted spelling. An explicit rename wins.
pub(crate) async fn alias<'a, P: Paths>(
    io: &P,
    path: &str,
    local: Option<&Row>,
    remote: Option<&'a Row>,
) -> Result<Option<&'a str>, P::Error> {
    let Some(other) = remote
        .and_then(|r| r.path.as_deref())
        .filter(|p| !p.is_empty() && *p != path)
    else {
        return Ok(None);
    };
    Ok(
        (local.and_then(|r| r.path.as_deref()) == Some(path) && io.same(path, other).await?)
            .then_some(other),
    )
}
pub(crate) async fn spelling<P: Paths>(
    io: &P,
    remote: &str,
    pending: Option<&mutation::Pending>,
) -> Result<String, P::Error> {
    match pending.filter(|p| p.op == crate::Operation::Upsert) {
        Some(p) => io.decrypt(p).await,
        None => Ok(remote.to_owned()),
    }
}

// Folding only narrows the candidates. The filesystem must confirm identity.
#[derive(Default)]
pub(crate) struct Spellings(std::collections::HashMap<String, Vec<String>>);

impl Spellings {
    pub fn insert(&mut self, path: String) {
        let key = crate::rules::path_alias_key(&path);
        self.0.entry(key).or_default().push(path);
    }

    pub async fn find<E>(
        &self,
        name: &str,
        same: impl AsyncFn(&str) -> Result<bool, E>,
    ) -> Result<Option<&str>, E> {
        if let Some(paths) = self.0.get(&crate::rules::path_alias_key(name)) {
            for path in paths {
                if same(path).await? {
                    return Ok(Some(path));
                }
            }
        }
        Ok(None)
    }
}
