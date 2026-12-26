use super::*;

const MIB: u64 = 1 << 20;

fn receive(c: &mut Controller, at: f64, duration: f64) {
    for _ in 0..SAMPLE_COUNT {
        c.download(HttpSample {
            started: at,
            finished: at + duration,
            bytes: MIB,
            note_ms: None,
        });
    }
}

#[test]
fn two_consistent_windows_estimate_inflight_bytes_from_delivery_rate_and_rtt() {
    for (rtt, width, bytes) in [(10., 2, 2 * MIB), (150., 7, MIB * 53 / 8)] {
        let mut c = Controller::default();
        c.control(0., rtt);
        c.control(0., 180.);
        receive(&mut c, 200., 160.);
        assert_eq!(c.targets(360.), Targets::default());
        receive(&mut c, 360., 160.);
        let targets = c.targets(520.);
        assert_eq!(targets.upload, 2);
        assert_eq!(targets.download, width);
        assert_eq!(targets.download_bytes, Some(bytes));
        // A single slow batch or a stale response cannot retune the link.
        receive(&mut c, 520., 800.);
        receive(&mut c, 0., 50.);
        assert_eq!(c.targets(1320.), targets);
        assert_eq!(c.targets(50_000.), Targets::default());
    }
}

#[test]
fn large_heads_progress_and_sequential_readers_never_speculate() {
    let targets = Targets {
        upload: 4,
        download: 5,
        download_bytes: Some(3 * MIB),
    };
    assert!(Window::Download.allows(targets, 0, 0, 8 * MIB));
    assert!(!Window::Download.allows(targets, 1, 8 * MIB, MIB));
    assert!(Window::Download.allows(targets, 1, 2 * MIB, MIB));
    assert!(!Window::Download.allows(targets, 1, 2 * MIB, MIB + 1));
    assert!(!Window::Download.allows(targets, 5, 1, 1));
    let preparation = Preparation::default();
    for independent_reads in [false, true] {
        let window = Window::Upload {
            independent_reads,
            preparation: &preparation,
        };
        assert!(window.allows(targets, 0, 0, 8 * MIB));
        assert_eq!(window.allows(targets, 3, 3 * MIB, MIB), independent_reads);
        assert!(!window.allows(targets, 4, 4 * MIB, MIB));
    }
}

fn send(c: &Controller, stream: &Preparation, start: f64, gap: f64, ms: f64, busy: bool) -> usize {
    let mut previous = start;
    let depth = c.upload_depth(stream, start);
    for _ in 0..SAMPLE_COUNT {
        let ready = previous + gap;
        let admission = Admission {
            at: ready.min(previous),
            depth,
        };
        let finished = previous + ms;
        c.uploaded(
            stream,
            UploadSample {
                admission,
                previous,
                ready,
                finished,
                bytes: MIB,
            },
            busy,
        );
        previous = finished;
    }
    c.upload_depth(stream, previous)
}

#[test]
fn a_starved_put_can_try_an_extra_lane_and_must_show_a_real_gain() {
    let c = Controller::default();
    let stream = Preparation::default();
    assert_eq!(send(&c, &stream, 0., 40., 100., true), 2);
    assert_eq!(send(&c, &stream, 400., 40., 100., false), 3);
    assert_eq!(send(&c, &stream, 800., 5., 100., false), 2);
    assert_eq!(send(&c, &stream, 1200., 40., 100., false), 2);
    assert_eq!(send(&c, &stream, 7000., 40., 100., false), 3);
    assert_eq!(send(&c, &stream, 7400., 5., 80., false), 3);
    assert_eq!(send(&c, &stream, 7720., -60., 80., false), 2);
    assert_eq!(c.targets(8050.).download, 4);
}

#[test]
fn a_peer_and_previously_admitted_blocks_cannot_confirm_an_extra_slot() {
    let mut c = Controller::default();
    let stream = Preparation::default();
    let peer = Preparation::default();
    assert_eq!(send(&c, &stream, 0., 40., 100., false), 3);
    assert_eq!(send(&c, &peer, 400., 5., 50., false), 2);
    for admission in [
        Admission { at: 350., depth: 3 },
        Admission { at: 600., depth: 2 },
    ] {
        for i in 0..4 {
            let previous = 600. + i as f64 * 50.;
            c.uploaded(
                &stream,
                UploadSample {
                    admission,
                    previous,
                    ready: previous + 5.,
                    finished: previous + 50.,
                    bytes: MIB,
                },
                false,
            );
        }
    }
    assert_eq!(c.upload_depth(&stream, 800.), 3);
    // The actual wider run fails to improve and must still roll back.
    assert_eq!(send(&c, &stream, 800., 5., 100., false), 2);
    assert_eq!(send(&c, &peer, 1200., 40., 100., false), 3);
    c.backoff(1600.);
    assert_eq!(c.upload_depth(&peer, 1700.), 1);
    assert_eq!(c.upload_depth(&peer, 6600.), 2);
}

#[test]
fn invalid_feedback_small_payloads_and_late_replies_do_not_end_backoff() {
    let mut c = Controller::default();
    let stream = Preparation::default();
    let upload = |previous, ready, finished, bytes| UploadSample {
        admission: Admission {
            at: previous,
            depth: 2,
        },
        previous,
        ready,
        finished,
        bytes,
    };
    c.control(0., f64::NAN);
    c.control(0., 100.);
    receive(&mut c, 100., 110.);
    c.backoff(200.);
    c.backoff(210.);
    c.control(210., 220.);
    receive(&mut c, 150., 300.);
    for _ in 0..16 {
        c.uploaded(&stream, upload(150., 600., 700., MIB), false);
    }
    assert_eq!(
        c.targets(5199.),
        Targets {
            upload: 1,
            download: 1,
            download_bytes: None
        }
    );
    c.control(5200., 5300.);
    for _ in 0..16 {
        c.download(HttpSample {
            started: 5300.,
            finished: 5400.,
            bytes: 100,
            note_ms: None,
        });
        c.uploaded(&stream, upload(5300., 5350., 5400., 100), false);
        c.uploaded(&stream, upload(5400., 5450., 5400., MIB), false);
        c.uploaded(&stream, upload(5300., f64::NAN, 5400., MIB), false);
    }
    receive(&mut c, 5500., 200.);
    assert_eq!(c.targets(5700.), Targets::default());
    assert_eq!(c.upload_depth(&stream, 5700.), 2);
}
