use super::*;
use sync_scheduler::blocks::{Admission, Preparation, UploadSample, Window};

fn desktop() -> Memory {
    Memory::for_sync(
        ResourceProfile::ObsidianDesktop,
        Default::default(),
        str::to_owned,
    )
    .unwrap()
}

fn train(memory: &Memory, start: f64, rtt: f64) {
    memory.control_completed(start, start + rtt);
    for started in [start + 200., start + 360.] {
        for _ in 0..4 {
            memory.download_completed(HttpSample {
                started,
                finished: started + 160.,
                bytes: MIB,
                note_ms: None,
            });
        }
    }
}

#[test]
fn a_shared_download_target_counts_ready_bytes_once_and_preserves_every_head() {
    let memory = desktop();
    let peer = memory.clone();
    train(&memory, 0., 10.);
    let targets = peer.block_targets(520.).unwrap();
    assert_eq!(targets.download, 2);
    assert_eq!(targets.download_bytes, Some(2 * MIB));
    assert_eq!(memory.scheduling_targets().unwrap().blocks, 4);

    let slot = |count, bytes| peer.try_block_slot(Window::Download, count, bytes, 520.);
    let usage = || memory.scheduling_snapshot().unwrap().transport;
    let head = slot(0, MIB).unwrap();
    let q = memory.stages().unwrap();
    let lane = run_immediate(q.start(0, bulk(Stage::Disk, 4), 0)).unwrap();
    let get = lane.queue_transfer(MIB).unwrap();
    assert_eq!(usage().download_window, MIB);
    assert_eq!(usage().queued, MIB);
    // The same head also appears in the transport queue.
    let follower = slot(1, MIB).unwrap();
    assert_eq!(usage().download_window, 2 * MIB);
    let other = memory
        .try_block_slot(Window::Download, 0, 8 * MIB, 520.)
        .unwrap();
    assert!(slot(1, MIB).is_none());
    drop((get, lane, follower));
    assert_eq!(usage().download_window, 9 * MIB);
    assert!(slot(1, MIB).is_none());
    drop(other);
    assert!(slot(1, MIB).is_some());
    drop(head);
    assert_eq!(usage(), TransportUsage::default());
    idle(&memory);
}

#[test]
fn a_long_fast_link_respects_host_caps_pinned_targets_and_cancelled_feedback() {
    let memory = desktop();
    train(&memory, 0., 150.);
    assert_eq!(memory.scheduling_targets().unwrap().blocks, 4);
    assert_eq!(memory.block_targets(520.).unwrap().download, 7);
    let mut manual = memory.scheduling_targets().unwrap();
    manual.blocks = 3;
    memory.set_scheduling_targets(manual).unwrap();
    train(&memory, 600., 150.);
    assert_eq!(memory.block_targets(1120.).unwrap().download, 3);
    let baseline = memory.scheduling_snapshot().unwrap().baseline;
    memory.set_scheduling_targets(baseline).unwrap();
    assert_eq!(memory.block_targets(1120.).unwrap().download_bytes, None);
    memory.cancel("stopped".into());
    train(&memory, 1200., 150.);
    assert_eq!(memory.scheduling_targets(), Some(baseline));
    assert!(
        memory
            .try_block_slot(Window::Download, 0, MIB, 1720.)
            .is_none()
    );

    let narrow = mobile(1);
    train(&narrow, 0., 150.);
    let targets = narrow.block_targets(520.).unwrap();
    assert_eq!((targets.upload, targets.download), (1, 1));
    assert_eq!(narrow.scheduling_targets().unwrap().blocks, 1);
}

#[test]
fn pressure_on_another_session_prevents_an_upload_probe_without_widening_http() {
    let memory = desktop();
    let before = memory.scheduling_targets();
    let queue = memory.stages().unwrap();
    let lane = run_immediate(queue.start(0, bulk(Stage::Disk, 4), 2 * MIB)).unwrap();
    let body = lane.queue_transfer(2 * MIB).unwrap();
    let peer = memory.clone();
    let preparation = Preparation::default();
    let window = Window::Upload {
        independent_reads: true,
        preparation: &preparation,
    };
    let send = |start: f64| {
        for i in 0..4 {
            let previous = start + i as f64 * 100.;
            peer.block_uploaded(
                &preparation,
                UploadSample {
                    admission: Admission {
                        at: previous,
                        depth: 2,
                    },
                    previous,
                    ready: previous + 50.,
                    finished: previous + 100.,
                    bytes: MIB,
                },
            );
        }
        memory
            .try_block_slot(window, 2, MIB, start + 400.)
            .is_some()
    };
    assert!(!send(0.));
    drop((body, lane));
    assert!(send(400.));
    assert_eq!(memory.scheduling_targets(), before);
    memory.http_congested(800.);
    assert_eq!(memory.block_targets(900.).unwrap().upload, 1);
    assert_eq!(memory.block_targets(5800.).unwrap().upload, 2);
    idle(&memory);
}

#[test]
fn invalid_or_stale_download_events_cannot_retract_a_valid_target() {
    let memory = desktop();
    train(&memory, 0., 150.);
    let before = memory.block_targets(520.);
    for finished in [f64::NAN, 0., 140.] {
        memory.download_completed(HttpSample {
            started: 0.,
            finished,
            bytes: MIB,
            note_ms: None,
        });
        assert_eq!(memory.block_targets(520.), before);
    }
}

#[test]
fn a_download_probe_never_widens_another_sessions_file_window() {
    let memory = desktop();
    let peer = memory.clone();
    let baseline = peer.scheduling_targets().unwrap();
    train(&memory, 0., 150.);
    assert_eq!(memory.block_targets(520.).unwrap().download, 7);
    assert_eq!(peer.scheduling_targets(), Some(baseline));
    peer.http_completed(HttpSample {
        started: 31_000.,
        finished: 31_100.,
        bytes: MIB,
        note_ms: None,
    });
    peer.control_completed(31_100., 31_200.);
    assert_eq!(memory.block_targets(31_200.).unwrap().download, 4);
    assert_eq!(peer.scheduling_targets(), Some(baseline));
}

#[test]
fn another_throttle_extends_the_quiet_period_for_both_directions() {
    let memory = desktop();
    memory.http_congested(0.);
    memory.http_congested(4900.);
    let targets = memory.block_targets(5001.).unwrap();
    assert_eq!((targets.upload, targets.download), (1, 1));
    assert_eq!(memory.block_targets(9900.).unwrap().upload, 2);
}

#[test]
fn only_an_adaptive_get_can_borrow_additional_unused_payload_slots() {
    let memory = desktop();
    let queue = memory.stages().unwrap();
    let head = run_immediate(queue.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    let mut lanes = Vec::new();
    for _ in 1..4 {
        lanes.push(head.try_block(MIB, 0).unwrap().unwrap());
    }
    assert!(head.try_download(MIB, 0.).unwrap().is_none());
    train(&memory, 0., 150.);
    assert!(head.try_block(MIB, 1000).unwrap().is_none());
    for _ in 4..7 {
        lanes.push(head.try_download(MIB, 520.).unwrap().unwrap());
    }
    assert!(head.try_download(MIB, 520.).unwrap().is_none());
    lanes.pop();
    assert!(head.try_download(MIB, 31_000.).unwrap().is_none());
    assert_eq!(queue.pipeline_usage().bulk, 6);
    drop((head, lanes));
    idle(&memory);
}
