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

pub enum Reader<N> {
    Buffered(f64),
    Stream(N),
}

impl<N> Reader<N> {
    pub async fn open<E>(
        size: f64,
        open: impl AsyncFnOnce() -> Result<Option<N>, E>,
    ) -> Result<Self, E> {
        if should_stream(size)
            && let Some(reader) = open().await?
        {
            return Ok(Self::Stream(reader));
        }
        Ok(Self::Buffered(size))
    }

    pub async fn for_event<E>(
        initial: Option<Stat>,
        tracks_path: bool,
        open: impl AsyncFnOnce() -> Result<Option<N>, E>,
    ) -> Result<Self, E> {
        let size = initial.map_or(0., |stat| stat.size);
        if !tracks_path {
            return Ok(Self::Buffered(size));
        }
        Self::open(size, open).await
    }

    pub fn bytes(&self) -> f64 {
        match self {
            Self::Buffered(size) => *size,
            Self::Stream(_) => FILE_CHUNK_BYTES.into(),
        }
    }

    pub async fn event<E>(
        &self,
        initial: Option<Stat>,
        current: Option<LiveFile>,
        buffered: impl AsyncFnOnce() -> Result<String, E>,
        stream: impl AsyncFnOnce(&N, &str) -> Result<Content, E>,
    ) -> Result<Content, E> {
        if let (Self::Stream(reader), Some(file)) = (self, &current) {
            return stream(reader, &file.path).await;
        }
        Ok(Content {
            hash: buffered().await?,
            stat: current.map(|file| file.stat).or(initial),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    const LARGE: Stat = Stat {
        size: 9_000_000.,
        mtime: 1.,
    };

    #[test]
    fn buffered_events_use_live_stats_and_reserve_the_whole_file() {
        async {
            let reader = Reader::<()>::for_event(Some(LARGE), false, async || -> Result<_, ()> {
                panic!("cannot stream without a live path")
            })
            .await
            .unwrap();
            assert_eq!(reader.bytes(), LARGE.size);
            for current in [
                None,
                Some(LiveFile {
                    path: "moved".into(),
                    stat: Stat {
                        size: 12.,
                        mtime: 2.,
                    },
                }),
            ] {
                let expected = if current.is_some() { 12. } else { LARGE.size };
                let content = reader
                    .event(
                        Some(LARGE),
                        current,
                        async || Ok::<_, ()>("hash".into()),
                        async |_, _| unreachable!(),
                    )
                    .await
                    .unwrap();
                assert_eq!(content.stat.unwrap().size, expected);
            }
        }
        .now_or_never()
        .unwrap()
    }

    #[test]
    fn streamed_retries_follow_renames_and_keep_the_open_files_stat() {
        async {
            let reader = Reader::for_event(Some(LARGE), true, async || Ok::<_, ()>(Some(())))
                .await
                .unwrap();
            assert_eq!(reader.bytes(), f64::from(FILE_CHUNK_BYTES));
            for path in ["first", "moved"] {
                let current = LiveFile {
                    path: path.into(),
                    stat: LARGE,
                };
                let content = reader
                    .event(
                        Some(LARGE),
                        Some(current),
                        async || unreachable!(),
                        async |_, live| {
                            assert_eq!(live, path);
                            Ok::<_, ()>(Content {
                                hash: "hash".into(),
                                stat: Some(Stat {
                                    size: 7.,
                                    mtime: 3.,
                                }),
                            })
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(content.stat.unwrap().size, 7.);
            }
        }
        .now_or_never()
        .unwrap()
    }
}
