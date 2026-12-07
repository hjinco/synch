use super::{DownloadIo, Intent, MergeIo, Snapshot, replay_download, replay_merge};
use crate::{
    coordinator::{Coordinator, Resources, Store, retry},
    mutation::Row,
};
use serde::Deserialize;
use std::cell::Cell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub path: String,
    pub local_path: Option<String>,
    pub journal_id: Option<String>,
}

pub struct Replay<I> {
    pub io: I,
    pub base: Row,
    pub snapshot: Snapshot,
}

#[allow(async_fn_in_trait)]
pub trait JournalStore {
    type Error;
    type Replay: DownloadIo<Error = Self::Error> + MergeIo;
    async fn restore_files(&self) -> Result<(), Self::Error>;
    async fn intents(&self) -> Result<Vec<String>, Self::Error>;
    async fn reserve(&self) -> Result<(), Self::Error>;
    fn release(&self);
    async fn load(&self, id: &str) -> Result<Option<Header>, Self::Error>;
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;
    async fn open(&self) -> Result<Replay<Self::Replay>, Self::Error>;
    async fn discard(&self, journal: &str) -> Result<(), Self::Error>;
    async fn remove(&self, id: &str) -> Result<(), Self::Error>;
}

struct Reservation<'a, J: JournalStore>(&'a J);
impl<J: JournalStore> Drop for Reservation<'_, J> {
    fn drop(&mut self) {
        self.0.release();
    }
}

/// A skipped intent stays on disk and prevents caching this pass as complete.
/// Read the header under a watch. Once replay starts, a failure can follow a
/// partial write, so leave the intent for the next recovery pass.
pub async fn recover<J: JournalStore, S: Store<Error = J::Error>>(
    state: &Coordinator,
    store: &S,
    io: &J,
) -> Result<bool, J::Error> {
    io.restore_files().await?;
    let mut complete = true;
    for id in io.intents().await? {
        io.reserve().await?;
        let _reservation = Reservation(io);
        let writing = Cell::new(false);
        complete &= retry(
            async || {
                let watch = state.watch();
                let Some(header) = io.load(&id).await? else {
                    return Ok(true);
                };
                if io.excluded(&header.path).await? {
                    return Ok(false);
                }
                let keys = Resources {
                    entries: vec![id.clone()],
                    paths: std::iter::once(header.path)
                        .chain(header.local_path)
                        .collect(),
                };
                let _guard = watch.request(keys).resolve(store).await?;
                writing.set(true);
                let Replay {
                    io: writer,
                    base,
                    snapshot,
                } = io.open().await?;
                let done = match snapshot.intent {
                    Intent::Download { .. } => replay_download(&writer, &base, snapshot).await?,
                    Intent::Merge { .. } => replay_merge(&writer, &base, snapshot).await?,
                };
                if !done {
                    return Ok(false);
                }
                if let Some(journal) = header.journal_id {
                    io.discard(&journal).await?;
                }
                io.remove(&id).await?;
                Ok(true)
            },
            |error| !writing.get() && store.changed(error),
        )
        .await?;
    }
    Ok(complete)
}
