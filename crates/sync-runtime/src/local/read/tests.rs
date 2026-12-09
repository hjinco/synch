use super::*;
use futures_util::FutureExt;

const LARGE: Stat = Stat {
    size: 9_000_000.,
    mtime: 1.,
};

#[test]
fn buffered_events_use_live_stats_and_reserve_the_whole_file() {
    async {
        let reader = EventRead::<(), ()>::reserve(
            Some(LARGE),
            false,
            async || -> Result<_, ()> { panic!("cannot stream without a live path") },
            async |bytes| {
                assert_eq!(bytes, LARGE.size);
                Ok(())
            },
        )
        .await
        .unwrap();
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
                .read(
                    current,
                    |_| unreachable!(),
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
        let reader = EventRead::reserve(
            Some(LARGE),
            true,
            async || Ok::<_, ()>(Some(())),
            async |bytes| {
                assert_eq!(bytes, f64::from(FILE_CHUNK_BYTES));
                Ok(())
            },
        )
        .await
        .unwrap();

        for path in ["first", "moved"] {
            let current = LiveFile {
                path: path.into(),
                stat: LARGE,
            };
            let content = reader
                .read(
                    Some(current),
                    |_| unreachable!(),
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

#[test]
fn listed_files_reserve_for_the_selected_reader_before_hashing() {
    use std::cell::Cell;
    let chunk = f64::from(FILE_CHUNK_BYTES);
    for (size, available, expected) in [
        (chunk, true, chunk),
        (chunk + 1., false, chunk + 1.),
        (chunk + 1., true, chunk),
    ] {
        let opened = Cell::new(false);
        let reserved = Cell::new(false);
        let result = hash_listed(
            size,
            async || {
                opened.set(true);
                Ok::<_, ()>(available.then_some(()))
            },
            async |bytes| {
                assert_eq!(bytes, expected);
                reserved.set(true);
                Ok(())
            },
            async || {
                assert!(reserved.get());
                Ok("buffered".into())
            },
            async |()| {
                assert!(reserved.get());
                Ok("stream".into())
            },
        )
        .now_or_never()
        .unwrap()
        .unwrap();
        assert_eq!(opened.get(), size > chunk);
        assert_eq!(
            result,
            if size > chunk && available {
                "stream"
            } else {
                "buffered"
            }
        );
    }
}

#[test]
fn rejected_reservation_never_reads_content() {
    let result = hash_listed(
        LARGE.size,
        async || Ok(Some(())),
        async |_| Err::<(), _>("closed"),
        async || unreachable!(),
        async |_| unreachable!(),
    )
    .now_or_never();
    assert_eq!(result, Some(Err("closed")));
}

#[test]
fn cancelling_a_pending_hash_drops_the_reservation() {
    use std::rc::Rc;
    let lease = Rc::new(());
    let mut work = Box::pin(hash_listed(
        LARGE.size,
        async || Ok::<_, ()>(Some(())),
        async |_| Ok(lease.clone()),
        async || unreachable!(),
        async |_| std::future::pending().await,
    ));
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(Rc::strong_count(&lease), 2);
    drop(work);
    assert_eq!(Rc::strong_count(&lease), 1);
}

#[test]
fn missing_stream_path_never_falls_back_to_a_whole_file_read() {
    let read = EventRead::reserve(
        Some(LARGE),
        true,
        async || Ok::<_, ()>(Some(())),
        async |_| Ok(()),
    )
    .now_or_never()
    .unwrap()
    .unwrap();
    let result = read
        .read(
            None,
            str::to_owned,
            async || unreachable!(),
            async |_, _| unreachable!(),
        )
        .now_or_never()
        .unwrap();
    assert_eq!(
        result.err().as_deref(),
        Some("Missing live path for streamed file.")
    );
}

#[test]
fn event_reservation_survives_a_failed_read_until_the_event_is_dropped() {
    use std::rc::Rc;
    let lease = Rc::new(());
    let read = EventRead::reserve(
        Some(LARGE),
        false,
        async || Ok::<_, String>(None::<()>),
        async |_| Ok(lease.clone()),
    )
    .now_or_never()
    .unwrap()
    .unwrap();
    let failed = read
        .read(
            None,
            str::to_owned,
            async || Err("retry".into()),
            async |_, _| unreachable!(),
        )
        .now_or_never()
        .unwrap();
    assert_eq!(failed.err().as_deref(), Some("retry"));
    assert_eq!(Rc::strong_count(&lease), 2);
    let content = read
        .read(
            None,
            str::to_owned,
            async || Ok("hash".into()),
            async |_, _| unreachable!(),
        )
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(content.hash, "hash");
    assert_eq!(Rc::strong_count(&lease), 2);
    drop(read);
    assert_eq!(Rc::strong_count(&lease), 1);
}
