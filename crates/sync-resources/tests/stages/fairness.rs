use super::*;

#[test]
fn an_aged_attachment_keeps_bulk_headroom_while_waiting_for_cpu() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let attachment = queue.request(0, bulk(Stage::Cpu, 56));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }

    // Alternating CPU and memory pressure must not perpetually deny both
    // resources to the attachment. The protected share stays usable.
    let later = queue.request(0, bulk(Stage::Disk, 1));
    let note = run_immediate(queue.request(0, edit(Stage::Http, 8))).unwrap();
    assert_eq!(memory.pending(), 2);
    drop(cpu);
    let active = run_immediate(attachment).unwrap();
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    drop(active);
    drop((run_immediate(later).unwrap(), note));
    idle(&memory);
}

#[test]
fn growth_cannot_turn_a_protected_note_into_an_oversized_bulk_job() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let note = run_immediate(queue.request(0, edit(Stage::Cpu, 1))).unwrap();
    assert!(note.reservation.try_grow_to(8 * MIB).unwrap());
    assert!(!matches!(note.reservation.try_grow_to(64 * MIB), Ok(true)));
    assert_eq!(memory.usage().reserved, (8 * MIB) as f64);
    drop(note);
    idle(&memory);
}

#[test]
fn dropping_the_last_stage_owner_reconsiders_bytes_and_permits_together() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let owner = run_immediate(queue.request(0, bulk(Stage::Cpu, 56))).unwrap();
    let first = queue.request(
        0,
        Work {
            priority: Priority::Interactive,
            ..bulk(Stage::Cpu, 56)
        },
    );
    let last = queue.request(
        0,
        Work {
            priority: Priority::Background,
            ..edit(Stage::Cpu, 8)
        },
    );
    assert_eq!(memory.pending(), 2);
    drop(owner);
    // Both fit at this completion. A transient view with the CPU free but
    // 56 MiB still charged would let the background job jump the queue.
    drop(run_immediate(first).unwrap());
    drop(run_immediate(last).unwrap());
    idle(&memory);
}

#[test]
fn an_aged_note_waiting_for_cpu_leaves_unrelated_network_work_runnable() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let note = queue.request(0, edit(Stage::Cpu, 1));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }
    let outgoing = run_immediate(queue.request(0, bulk(Stage::Http, 56))).unwrap();
    drop(cpu);
    drop((run_immediate(note).unwrap(), outgoing));
    idle(&memory);
}

#[test]
fn alternating_reads_and_hashes_yield_to_a_combined_stage() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let pair = queue.request(0, bulk(Stage::ReadAndHash, 4));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }
    let read = queue.request(0, edit(Stage::Disk, 1));
    assert_eq!(memory.pending(), 2);
    drop(cpu);
    drop(run_immediate(pair).unwrap());
    drop(run_immediate(read).unwrap());
    idle(&memory);
}
