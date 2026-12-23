use super::conflict_path;
use std::collections::BTreeMap;
use sync_simulation_harness::{Fault, Request, ScanEdit, UploadStage, World};
use sync_simulation_host::Result;

const NOTE: &str = "note.md";
const MOVED: &str = "archive/moved.md";
const BASE: &[u8] = b"a\nb\nc\n";
const LOCAL: &[u8] = b"mine\nb\nc\n";
const REMOTE: &[u8] = b"a\nb\ntheirs\n";
const OVERLAP: &[u8] = b"theirs\nb\nc\n";
const MERGED: &[u8] = b"mine\nb\ntheirs\n";

// The server starts keeping versions on the first update. Publish the
// common text as a revision so every device can merge against it.
fn publish_base(world: &World, base: &[u8]) -> Result<String> {
    let id = world.seed(&[(NOTE, b"draft\n")])?[NOTE].clone();
    world.write(0, NOTE, base)?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.expect_files(&[(NOTE, base)])?[NOTE], id);
    Ok(id)
}

/// Both devices edit offline. Either editor can also move the note.
fn edit_and_move(world: &World, mover: usize, to: &str) -> Result<String> {
    let id = publish_base(world, BASE)?;
    world.write(0, NOTE, LOCAL)?;
    world.write(1, NOTE, REMOTE)?;
    world.rename(mover, NOTE, to)?;
    world.push(1)?;
    Ok(id)
}

#[test]
fn nonoverlapping_edits_merge_at_the_selected_name_before_applying_conflict_policy() -> Result<()> {
    for mover in [0, 1] {
        for prefer_remote in [false, true] {
            let mut world = World::pair()?;
            let original = edit_and_move(&world, mover, MOVED)?;
            world.set_prefer_remote(0, prefer_remote)?;
            let before = world.writes();
            world.pull(0)?;
            assert_eq!(
                world.files(0)[MOVED],
                MERGED,
                "mover={mover}, prefer_remote={prefer_remote}"
            );
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.cursor(), before.0 + 1);
            assert_eq!(world.stale_rejections(), 0);
            assert_eq!(world.writes().1, before.1 + 1);
            let ids = world.expect_files(&[(MOVED, MERGED)])?;
            assert_eq!(ids[MOVED], original);
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn moving_to_txt_keeps_nonoverlapping_edits_separate_in_either_order() -> Result<()> {
    let moved = "archive/moved.txt";
    for mover in [0, 1] {
        let mut world = World::pair_with_other_files()?;
        let original = edit_and_move(&world, mover, moved)?;
        world.pull(0)?;
        let copy = conflict_path(&world)?;
        let incoming = if mover == 1 { moved } else { NOTE };
        assert_eq!(world.files(0)[incoming], REMOTE);
        assert_eq!(world.files(0)[&copy], LOCAL);
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(incoming, REMOTE), (&copy, LOCAL)])?;
        assert_eq!(ids[incoming], original);
        assert_ne!(ids[&copy], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn only_overlapping_edits_use_the_device_conflict_policy() -> Result<()> {
    for prefer_remote in [false, true] {
        for overlap in [false, true] {
            let mut world = World::pair()?;
            let original = publish_base(&world, BASE)?;
            let incoming = if overlap { OVERLAP } else { REMOTE };
            world.write(0, NOTE, LOCAL)?;
            world.write(1, NOTE, incoming)?;
            world.push(1)?;
            world.set_prefer_remote(0, prefer_remote)?;
            world.reopen(0)?;
            let before = world.cursor();
            world.pull(0)?;
            let expected = if overlap { incoming } else { MERGED };
            assert_eq!(world.files(0)[NOTE], expected);
            world.push(0)?;
            world.pull_all()?;
            let ids = if overlap && !prefer_remote {
                let copy = conflict_path(&world)?;
                let ids = world.expect_files(&[(NOTE, expected), (&copy, LOCAL)])?;
                assert_ne!(ids[&copy], original);
                ids
            } else {
                world.expect_files(&[(NOTE, expected)])?
            };
            assert_eq!(ids[NOTE], original);
            assert_eq!(
                world.cursor(),
                before + u64::from(!overlap || !prefer_remote)
            );
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn a_remote_deletion_respects_the_device_policy_for_local_moves_and_edits() -> Result<()> {
    for prefer_remote in [false, true] {
        for moved in [false, true] {
            let mut world = World::pair()?;
            let original = world.seed(&[(NOTE, BASE)])?;
            let bytes = if moved {
                world.rename(0, NOTE, MOVED)?;
                BASE
            } else {
                world.write(0, NOTE, LOCAL)?;
                LOCAL
            };
            world.delete(1, NOTE)?;
            world.push(1)?;
            world.set_prefer_remote(0, prefer_remote)?;
            let before = world.writes();
            world.pull(0)?;
            assert_eq!(world.files(0).is_empty(), prefer_remote, "moved={moved}");
            world.push(0)?;
            world.pull_all()?;
            if prefer_remote {
                world.expect_files(&[])?;
                assert_eq!(world.writes(), before);
            } else {
                let copy = conflict_path(&world)?;
                let ids = world.expect_files(&[(&copy, bytes)])?;
                assert_ne!(ids[&copy], original[NOTE]);
                assert_eq!(world.cursor(), before.0 + 1);
            }
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn identical_edits_publish_only_the_local_rename_without_uploading_the_note_again() -> Result<()> {
    for prefer_remote in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        world.rename(0, NOTE, MOVED)?;
        world.write(1, NOTE, LOCAL)?;
        world.push(1)?;
        let before = world.writes();
        world.set_prefer_remote(0, prefer_remote)?;
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(MOVED, LOCAL)])?;
        assert_eq!(ids[MOVED], original[NOTE]);
        assert_eq!(world.writes().1, before.1);
        assert_eq!(world.cursor(), before.0 + 1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_conflict_at_the_same_destination_survives_restart_after_the_remote_write() -> Result<()> {
    for newer in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        for (peer, bytes) in [(0, LOCAL), (1, OVERLAP)] {
            world.rename(peer, NOTE, MOVED)?;
            world.write(peer, MOVED, bytes)?;
        }
        world.push(1)?;
        let original_cursor = world.cursor();
        world.cancel_after_install(0, MOVED)?;
        world.reopen(0)?;
        let copy = conflict_path(&world)?;
        assert_eq!(world.files(0)[MOVED], OVERLAP);
        assert_eq!(world.files(0)[&copy], LOCAL);

        assert_eq!(world.cursor(), original_cursor);
        let remote = if newer {
            world.write(1, MOVED, b"latest")?;
            world.push(1)?;
            b"latest".as_slice()
        } else {
            OVERLAP
        };
        let before = world.cursor();
        world.sync_in_order(0, 1)?;
        let ids = world.expect_files(&[(MOVED, remote), (&copy, LOCAL)])?;
        assert_eq!(ids[MOVED], original[NOTE]);
        assert_ne!(ids[&copy], original[NOTE]);
        assert_eq!(world.cursor(), before + 1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_interrupted_conflict_publishes_the_local_edit_once_with_new_history() -> Result<()> {
    for deleted in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        if deleted {
            world.delete(1, NOTE)?;
        } else {
            world.write(1, NOTE, OVERLAP)?;
        }
        world.push(1)?;
        let before = world.cursor();
        if deleted {
            world.interrupt(0, Fault::AfterWrite)?;
        } else {
            world.cancel_after_install(0, NOTE)?;
            world.reopen(0)?;
        }
        let copy = conflict_path(&world)?;
        assert_eq!(world.files(0)[&copy], LOCAL);
        assert_eq!(world.cursor(), before);

        world.sync_in_order(0, 1)?;
        let mut expected = vec![(copy.as_str(), LOCAL)];
        if !deleted {
            expected.push((NOTE, OVERLAP));
        }
        let ids = world.expect_files(&expected)?;
        assert_ne!(ids[&copy], original[NOTE]);
        if !deleted {
            assert_eq!(ids[NOTE], original[NOTE]);
        }
        assert_eq!(world.cursor(), before + 1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_clean_merge_survives_a_restart_after_the_move_or_the_merged_write() -> Result<()> {
    for after_merge in [false, true] {
        let mut world = World::pair()?;
        let original = edit_and_move(&world, 1, MOVED)?;
        let before = world.cursor();
        if after_merge {
            // The first write is the move. Stop after the merged text reaches disk.
            world.interrupt_on(0, Request::Pull, Fault::AfterWrite, 1)?;
        } else {
            world.cancel_after_install(0, MOVED)?;
            world.reopen(0)?;
        }
        let files = world.files(0);
        assert_eq!(files.len(), 1);
        assert_eq!(files[MOVED], if after_merge { MERGED } else { LOCAL });
        world.sync_in_order(0, 1)?;
        let ids = world.expect_files(&[(MOVED, MERGED)])?;
        assert_eq!(ids[MOVED], original);
        assert_eq!(world.cursor(), before + 1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_newer_edit_can_merge_after_an_interrupted_move_even_with_a_reused_name() -> Result<()> {
    for reuse in [false, true] {
        let mut world = World::pair()?;
        let original = publish_base(&world, BASE)?;
        world.write(0, NOTE, LOCAL)?;
        if reuse {
            world.rename(0, NOTE, "local.md")?;
            world.write(0, NOTE, b"unrelated")?;
        }
        world.write(1, NOTE, REMOTE)?;
        world.rename(1, NOTE, MOVED)?;
        world.push(1)?;
        world.cancel_after_install(0, MOVED)?;
        world.reopen(0)?;
        assert_eq!(world.files(0)[MOVED], LOCAL);
        world.write(1, MOVED, b"a\nb\nlatest\n")?;
        world.push(1)?;
        let before = world.cursor();
        world.pull(0)?;
        let merged = b"mine\nb\nlatest\n".as_slice();
        assert_eq!(world.files(0)[MOVED], merged);
        world.push(0)?;
        world.pull_all()?;
        let mut expected = vec![(MOVED, merged)];
        if reuse {
            expected.push((NOTE, b"unrelated"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids[MOVED], original);
        if reuse {
            assert_ne!(ids[NOTE], original);
        }
        assert_eq!(world.cursor(), before + 1 + u64::from(reuse));
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_append_before_install_merges_against_the_previous_note_after_restart() -> Result<()> {
    let mut world = World::pair()?;
    let original = publish_base(&world, BASE)?;
    world.write(1, NOTE, OVERLAP)?;
    world.push(1)?;
    world.interrupt(0, Fault::WriteError)?;
    assert_eq!(world.files(0)[NOTE], BASE);
    world.write_unnoticed(0, NOTE, b"a\nb\nc\nextra\n");
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[(NOTE, b"theirs\nb\nc\nextra\n")])?;
    assert_eq!(ids[NOTE], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn joining_with_identical_files_keeps_remote_history_and_syncs_later_edits() -> Result<()> {
    let mut world = World::replicas(1)?;
    let files: &[(&str, &[u8])] = &[(NOTE, BASE), ("image.png", b"\0\xff"), ("empty.md", b"")];
    let original = world.seed(files)?;
    let before = world.writes();
    let peer = world.join()?;
    for &(path, bytes) in files {
        world.write_unnoticed(peer, path, bytes);
    }
    world.sync_once(peer)?;
    assert_eq!(world.expect_files(files)?, original);
    assert_eq!(world.writes(), before);

    world.reopen(peer)?;
    for (writer, reader, content) in [(0, peer, REMOTE), (peer, 0, LOCAL)] {
        world.write(writer, NOTE, content)?;
        world.sync_once(writer)?;
        world.sync_once(reader)?;
        assert_eq!(
            world.expect_files(&[(NOTE, content), files[1], files[2]])?,
            original
        );
    }
    assert_eq!(world.expect_stable()?, original);
    Ok(())
}

#[test]
fn joining_with_a_different_file_at_the_same_path_respects_conflict_policy() -> Result<()> {
    for prefer_remote in [false, true] {
        let mut world = World::replicas(1)?;
        let original = world.seed(&[(NOTE, REMOTE)])?;
        let peer = world.join()?;
        world.set_prefer_remote(peer, prefer_remote)?;
        world.write_unnoticed(peer, NOTE, LOCAL);
        world.write_unnoticed(peer, "extra.md", BASE);
        world.sync_once(peer)?;
        assert_eq!(world.files(peer)[NOTE], REMOTE);
        world.sync_once(0)?;
        let mut expected = vec![(NOTE, REMOTE), ("extra.md", BASE)];
        let copy;
        if !prefer_remote {
            copy = conflict_path(&world)?;
            expected.push((&copy, LOCAL));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids[NOTE], original[NOTE]);
        assert_eq!(world.cursor(), expected.len() as u64);
        assert_eq!(world.expect_stable()?, ids);
    }
    Ok(())
}

#[test]
fn independent_markdown_edits_merge_in_every_reconnect_order() -> Result<()> {
    for order in [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ] {
        let mut world = World::replicas(3)?;
        let original = publish_base(&world, b"one\n-\ntwo\n-\nthree\n")?;
        world.write(0, NOTE, "첫째\n-\ntwo\n-\nthree\n")?;
        world.write(1, NOTE, "one\n-\n둘째\n-\nthree\n")?;
        world.write(2, NOTE, "one\n-\ntwo\n-\n셋째\n")?;
        world.sync_sequence(&order)?;
        let ids = world.expect_files(&[(NOTE, "첫째\n-\n둘째\n-\n셋째\n".as_bytes())])?;
        assert_eq!(ids[NOTE], original, "order={order:?}");
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn pending_binary_edit_is_copied_unless_remote_is_preferred() -> Result<()> {
    let path = "Folder/image.bin";
    let local = &[0, 255, 9, 3];
    let remote = &[0, 8, 254, 3];
    for prefer_remote in [false, true] {
        let mut world = World::pair_with_other_files()?;
        let original = world.seed(&[(path, b"base")])?;
        world.set_prefer_remote(0, prefer_remote)?;
        for (peer, bytes) in [(0, local), (1, remote)] {
            world.write_unnoticed(peer, path, bytes);
            world.scan(peer)?;
        }
        world.push(1)?;
        world.pull(0)?;

        let mut expected = BTreeMap::from([(path.to_owned(), remote.to_vec())]);
        if !prefer_remote {
            let copy = conflict_path(&world)?;
            assert!(copy.starts_with("Folder/image (conflict ") && copy.ends_with(").bin"));
            expected.insert(copy, local.to_vec());
        }
        assert_eq!(world.files(0), expected);
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_snapshot(&expected)?;
        assert_eq!(ids[path], original[path]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_scan_publishes_only_the_surviving_edit_of_an_unsent_conflict_copy() -> Result<()> {
    for remove in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        world.write(1, NOTE, OVERLAP)?;
        world.push(1)?;
        world.pull(0)?;
        let copy = conflict_path(&world)?;
        assert_eq!(world.files(0)[&copy], LOCAL);
        // A pull records the draft hash. Its file stat is populated by the scan below.
        let initial = world
            .local_snapshot(0)?
            .expect_files(&[(NOTE, OVERLAP), (&copy, LOCAL)])?;
        assert_ne!(initial[&copy], original[NOTE]);
        let before = world.writes();
        let mut expected = vec![(NOTE, OVERLAP)];
        if remove {
            world.delete_unnoticed(0, &copy)?;
        } else {
            world.write_unnoticed(0, &copy, b"revised");
            expected.push((&copy, b"revised"));
        }
        world.scan(0)?;
        let local = world.expect_local(0, &expected)?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids, local);
        assert_eq!(ids[NOTE], original[NOTE]);
        if remove {
            assert_eq!(world.writes(), before);
        } else {
            assert_eq!(ids[&copy], initial[&copy]);
            assert_eq!(world.cursor(), before.0 + 1);
            assert_eq!(world.writes().1, before.1 + 1);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_recreated_file_survives_a_rejected_delete() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[(NOTE, BASE)])?;
    world.delete(0, NOTE)?;
    world.write(1, NOTE, REMOTE)?;
    world.race_commit(0, ScanEdit::Create(NOTE, LOCAL), 1)?;
    assert_eq!(world.stale_rejections(), 1);
    assert!(world.files(0).values().any(|b| b == LOCAL));
    world.pull_all()?;
    let copy = conflict_path(&world)?;
    let ids = world.expect_files(&[(NOTE, REMOTE), (&copy, LOCAL)])?;
    assert_eq!(ids[NOTE], original[NOTE]);
    assert_ne!(ids[&copy], original[NOTE]);
    assert_eq!(world.cursor(), 3);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn removing_a_pending_upload_cannot_delete_the_winning_edit() -> Result<()> {
    for rejected in [true, false] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        world.write(1, NOTE, REMOTE)?;
        if rejected {
            world.race_commit(0, ScanEdit::Delete(NOTE), 1)?;
            assert_eq!(world.stale_rejections(), 1);
        } else {
            world.cancel_upload(0, UploadStage::Commit)?;
            world.delete_unnoticed(0, NOTE)?;
            world.scan(0)?;
            world.push(1)?;
            // The first pull resolves the interrupted dispatch. The rescan
            // must not turn the missing upload source into a remote delete.
            let before = world.writes();
            world.pull(0)?;
            world.push(0)?;
            assert_eq!(world.writes(), before);
        }
        world.pull_all()?;
        assert_eq!(world.expect_files(&[(NOTE, REMOTE)])?, original);
        assert_eq!(world.cursor(), 2);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_interrupted_merge_is_published_once_after_a_second_restart() -> Result<()> {
    let mut world = World::pair()?;
    let id = publish_base(&world, BASE)?;
    world.write(0, NOTE, LOCAL)?;
    world.write(1, NOTE, REMOTE)?;
    world.push(1)?;
    let before = world.writes();
    world.interrupt(0, Fault::AfterWrite)?;
    assert_eq!(world.files(0)[NOTE], MERGED);
    world.pull(0)?;
    assert_eq!(world.writes(), before);
    assert_eq!(world.files(0)[NOTE], MERGED);
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[(NOTE, MERGED, &id)])?;
    assert_eq!(world.cursor(), before.0 + 1);
    assert_eq!(world.writes().1, before.1 + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_encrypted_whole_is_the_common_base_for_two_offline_editors() -> Result<()> {
    for incoming in [REMOTE, OVERLAP] {
        let mut world = World::pair()?;
        let original = world.seed_legacy(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        world.write(1, NOTE, incoming)?;
        world.push(1)?;
        world.reopen(0)?;
        world.pull(0)?;
        let conflict = if incoming == OVERLAP {
            Some(conflict_path(&world)?)
        } else {
            None
        };
        let mut expected = vec![(NOTE, if conflict.is_some() { OVERLAP } else { MERGED })];
        if let Some(path) = &conflict {
            expected.push((path, LOCAL));
        }
        let local = world.local_snapshot(0)?.expect_files(&expected)?;
        assert_eq!(local[NOTE], original[NOTE]);
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(&expected)?, local);
        assert_eq!(world.cursor(), 3);
        world.expect_stable()?;
    }
    Ok(())
}
