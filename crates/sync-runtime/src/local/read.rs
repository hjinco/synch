//! Choose the reader before reserving memory. Keep it for every retry, but
//! resolve the live file again because a queued rename may have moved it.
use super::{Stat, events::Content};
use crate::memory::{FILE_CHUNK_BYTES, should_stream};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct LiveFile {
    pub path: String,
    #[serde(flatten)]
    pub stat: Stat,
}

async fn stream<N, E>(
    size: f64,
    open: impl AsyncFnOnce() -> Result<Option<N>, E>,
) -> Result<Option<N>, E> {
    if should_stream(size) {
        open().await
    } else {
        Ok(None)
    }
}

pub(crate) async fn open_stream<H: sync_platform::Content>(
    host: &H,
    size: f64,
) -> Result<Option<H::Reader>, H::Error> {
    stream(size, async || host.open_reader().await).await
}

fn charge(size: f64, streaming: bool) -> f64 {
    if streaming {
        FILE_CHUNK_BYTES.into()
    } else {
        size
    }
}

/// Scans and standalone hashes release their reservation as soon as hashing ends.
pub async fn hash_listed<N, R, E>(
    size: f64,
    open: impl AsyncFnOnce() -> Result<Option<N>, E>,
    reserve: impl AsyncFnOnce(f64) -> Result<R, E>,
    buffered: impl AsyncFnOnce() -> Result<String, E>,
    streamed: impl AsyncFnOnce(N) -> Result<String, E>,
) -> Result<String, E> {
    let reader = stream(size, open).await?;
    let _reservation = reserve(charge(size, reader.is_some())).await?;
    match reader {
        Some(reader) => streamed(reader).await,
        None => buffered().await,
    }
}

/// Pull and recovery already own a reservation. Extend it without waiting
/// while holding the file path.
pub(crate) async fn hash_file<H: sync_platform::VaultContent>(
    host: &H,
    path: &str,
    size: f64,
    reservation: &H::Reservation,
) -> Result<String, H::Error> {
    if let Some(reader) = open_stream(host, size).await? {
        host.retain(reservation, FILE_CHUNK_BYTES.into())?;
        host.hash_stream(&reader, path, size).await
    } else {
        let bytes = host.read_for_merge(path, size, reservation).await?;
        host.hash(bytes).await.map(|(hash, _)| hash)
    }
}

/// Event admission precedes path locking. Keep both the reader and the
/// reservation through retries and the final store write.
pub struct EventRead<N, R> {
    reader: Option<N>,
    initial: Option<Stat>,
    _reservation: R,
}

impl<N, R> EventRead<N, R> {
    pub async fn reserve<E>(
        initial: Option<Stat>,
        tracks_path: bool,
        open: impl AsyncFnOnce() -> Result<Option<N>, E>,
        reserve: impl AsyncFnOnce(f64) -> Result<R, E>,
    ) -> Result<Self, E> {
        let size = initial.map_or(0., |stat| stat.size);
        let reader = if tracks_path {
            stream(size, open).await?
        } else {
            None
        };
        let reservation = reserve(charge(size, reader.is_some())).await?;
        Ok(Self {
            reader,
            initial,
            _reservation: reservation,
        })
    }

    pub async fn read<E>(
        &self,
        current: Option<LiveFile>,
        invalid: impl FnOnce(&str) -> E,
        buffered: impl AsyncFnOnce() -> Result<String, E>,
        stream: impl AsyncFnOnce(&N, &str) -> Result<Content, E>,
    ) -> Result<Content, E> {
        if let Some(reader) = &self.reader {
            // A chunk reservation cannot cover a whole-file fallback.
            let file = current.ok_or_else(|| invalid("Missing live path for streamed file."))?;
            return stream(reader, &file.path).await;
        }
        Ok(Content {
            hash: buffered().await?,
            stat: current.map(|file| file.stat).or(self.initial),
        })
    }
}

#[cfg(test)]
mod tests;
