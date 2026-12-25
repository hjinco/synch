use sync_simulation_harness::{Fault, Request, World};
use sync_simulation_host::Result;

#[test]
fn edited_move_keeps_history_at_a_deleted_name_after_restart() -> Result<()> {
    for lost_receipt in [false, true] {
        // Identical bytes must not revive the deleted file's history.
        for text in ["edited", "removed"] {
            let mut world = World::pair()?;
            let original = world.seed(&[("old.md", b"removed"), ("keep.md", b"original")])?;
            world.delete(0, "old.md")?;
            if lost_receipt {
                world.interrupt(0, Fault::AfterCommit)?;
            }
            // The edit reaches disk before the watcher observes the move.
            world.write_unnoticed(0, "keep.md", text.as_bytes());
            world.rename(0, "keep.md", "old.md")?;
            world.reopen(0)?;
            world.sync_in_order(0, 1)?;

            let ids = world.expect_files(&[("old.md", text.as_bytes())])?;
            assert_eq!(
                ids["old.md"], original["keep.md"],
                "lost receipt={lost_receipt}, saved {text:?}"
            );
            assert_eq!(world.expect_stable()?, ids);
        }
    }
    Ok(())
}

#[test]
fn an_interrupted_pull_combines_an_offline_edit_and_a_move_after_restart() -> Result<()> {
    let moved = "archive/note.md";
    for edit_first in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"before")])?;
        world.rename(0, "note.md", moved)?;
        world.write(1, "note.md", b"offline edit")?;
        let (first, second) = if edit_first { (1, 0) } else { (0, 1) };
        world.push(first)?;

        // The new contents reached the destination before the crash.
        // Check the reopened disk before recovery can repair either path.
        world.cancel_after_install(second, moved)?;
        world.reopen(second)?;
        let files = world.files(second);
        assert_eq!(files.len(), 1, "edit first={edit_first}");
        assert_eq!(files[moved], b"offline edit", "edit first={edit_first}");

        world.sync_in_order(second, first)?;
        let ids = world.expect_files(&[(moved, b"offline edit")])?;
        assert_eq!(ids[moved], original["note.md"], "edit first={edit_first}");
        world.expect_stable()?;
    }
    Ok(())
}

fn rotate_names(world: &World, names: &[&str]) -> Result<()> {
    world.rename(0, names[0], "temp.md")?;
    world.push(0)?;
    for pair in names.windows(2) {
        world.rename(0, pair[1], pair[0])?;
        world.push(0)?;
    }
    world.rename(0, "temp.md", names.last().unwrap())?;
    world.push(0)
}

#[test]
fn a_swap_preserves_both_identities_even_when_the_temporary_name_is_never_seen() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
    rotate_names(&world, &["a.md", "b.md"])?;
    let before = world.writes();
    let fresh = world.join()?;
    world.sync_sequence(&[0, 1, fresh])?;
    let ids = world.expect_files(&[("a.md", b"right"), ("b.md", b"left")])?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_swap_resumes_after_each_file_operation() -> Result<()> {
    for skip in 0..3 {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
        rotate_names(&world, &["a.md", "b.md"])?;
        let before = world.cursor();
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
        let files = world.files(1);
        assert_eq!(files.len(), if skip == 2 { 2 } else { 1 });
        assert!(!world.cursors_aligned());
        world.sync_once(1)?;
        let ids = world.expect_files(&[("a.md", b"right"), ("b.md", b"left")])?;
        assert_eq!(ids["a.md"], original["b.md"]);
        assert_eq!(ids["b.md"], original["a.md"]);
        assert_eq!(world.cursor(), before);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_offline_edit_follows_its_history_through_a_swap() -> Result<()> {
    for path in ["a.md", "b.md"] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
        world.write(1, path, b"offline")?;
        rotate_names(&world, &["a.md", "b.md"])?;
        world.sync_in_order(1, 0)?;
        let expected: &[(&str, &[u8])] = if path == "a.md" {
            &[("a.md", b"right"), ("b.md", b"offline")]
        } else {
            &[("a.md", b"offline"), ("b.md", b"left")]
        };
        let ids = world.expect_files(expected)?;
        assert_eq!(ids["a.md"], original["b.md"]);
        assert_eq!(ids["b.md"], original["a.md"]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn identical_bytes_still_swap_history() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"same"), ("b.md", b"same")])?;
    rotate_names(&world, &["a.md", "b.md"])?;
    world.pull(1)?;
    let ids = world.expect_files(&[("a.md", b"same"), ("b.md", b"same")])?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_swap_cannot_overwrite_a_missed_save() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
    rotate_names(&world, &["a.md", "b.md"])?;
    world.write_unnoticed(1, "a.md", b"unsaved");
    world.pull(1)?;
    assert_eq!(world.files(1)["a.md"], b"unsaved");
    assert_eq!(world.files(1)["b.md"], b"right");
    world.sync_in_order(1, 0)?;
    let ids = world.expect_files(&[("a.md", b"right"), ("b.md", b"unsaved")])?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_interrupted_swap_finishes_before_a_later_remote_edit() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
    rotate_names(&world, &["a.md", "b.md"])?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1).len(), 1);
    world.write(0, "a.md", b"newer")?;
    world.push(0)?;
    world.sync_once(1)?;
    let ids = world.expect_files(&[("a.md", b"newer"), ("b.md", b"left")])?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_swap_can_span_two_listing_pages() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
    world.rename(0, "a.md", "temp.md")?;
    world.push(0)?;
    world.rename(0, "b.md", "a.md")?;
    world.push(0)?;
    let mut expected = std::collections::BTreeMap::from([
        ("a.md".to_owned(), b"right".to_vec()),
        ("b.md".to_owned(), b"left".to_vec()),
    ]);
    for i in 0..100 {
        let path = format!("notes/{i}.md");
        world.write(0, &path, b"note")?;
        expected.insert(path, b"note".to_vec());
    }
    world.push(0)?;
    world.rename(0, "temp.md", "b.md")?;
    world.push(0)?;
    world.pull(1)?;
    let ids = world.expect_snapshot(&expected)?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn rename_cycles_preserve_every_history_without_republishing() -> Result<()> {
    for n in [3, 4, 10, 101] {
        let mut world = World::pair()?;
        let names: Vec<_> = (0..n).map(|i| format!("{i}.md")).collect();
        let names: Vec<_> = names.iter().map(String::as_str).collect();
        let files: Vec<_> = names.iter().map(|&p| (p, p.as_bytes())).collect();
        let original = world.seed(&files)?;
        rotate_names(&world, &names)?;
        let before = world.writes();
        world.sync_once(1)?;
        let expected: Vec<_> = names
            .iter()
            .enumerate()
            .map(|(i, &p)| (p, files[(i + 1) % n].1))
            .collect();
        let ids = world.expect_files(&expected)?;
        for (i, &p) in names.iter().enumerate() {
            assert_eq!(ids[p], original[names[(i + 1) % n]]);
        }
        assert_eq!(world.writes(), before);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn rename_cycles_resume_after_every_file_operation() -> Result<()> {
    for skip in 0..=4 {
        let mut world = World::pair()?;
        let original = world.seed(&[
            ("a.md", b"A"),
            ("b.md", b"B"),
            ("c.md", b"B"),
            ("d.md", b"D"),
        ])?;
        rotate_names(&world, &["a.md", "b.md", "c.md", "d.md"])?;
        let before = world.cursor();
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
        assert_eq!(world.files(1).len(), if skip == 4 { 4 } else { 3 });
        assert!(!world.cursors_aligned());
        world.sync_once(1)?;
        let ids = world.expect_files(&[
            ("a.md", b"B"),
            ("b.md", b"B"),
            ("c.md", b"D"),
            ("d.md", b"A"),
        ])?;
        for (to, from) in [
            ("a.md", "b.md"),
            ("b.md", "c.md"),
            ("c.md", "d.md"),
            ("d.md", "a.md"),
        ] {
            assert_eq!(ids[to], original[from]);
        }
        assert_eq!(world.cursor(), before);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn disjoint_cycles_carry_offline_edits_to_their_new_names() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[
        ("a.md", b"A"),
        ("b.md", b"B"),
        ("c.md", b"C"),
        ("d.md", b"D"),
        ("e.md", b"E"),
    ])?;
    world.write(1, "a.md", b"offline A")?;
    world.write(1, "b.md", b"offline B")?;
    rotate_names(&world, &["a.md", "c.md", "e.md"])?;
    rotate_names(&world, &["b.md", "d.md"])?;
    world.sync_in_order(1, 0)?;
    let ids = world.expect_files(&[
        ("a.md", b"C"),
        ("b.md", b"D"),
        ("c.md", b"E"),
        ("d.md", b"offline B"),
        ("e.md", b"offline A"),
    ])?;
    for (to, from) in [
        ("a.md", "c.md"),
        ("c.md", "e.md"),
        ("e.md", "a.md"),
        ("b.md", "d.md"),
        ("d.md", "b.md"),
    ] {
        assert_eq!(ids[to], original[from]);
    }
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_interrupted_cycle_never_overwrites_a_save_in_the_vacancy() -> Result<()> {
    for skip in 0..3 {
        let mut world = World::pair()?;
        world.seed(&[("a.md", b"A"), ("b.md", b"B"), ("c.md", b"C")])?;
        let names = ["a.md", "b.md", "c.md"];
        rotate_names(&world, &names)?;
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
        let files = world.files(1);
        assert_eq!(files.len(), 2);
        let gap = names.into_iter().find(|p| !files.contains_key(*p)).unwrap();
        world.write_unnoticed(1, gap, b"new save");
        world.pull(1)?;
        assert_eq!(world.files(1)[gap], b"new save");
        assert_eq!(world.sync_once(1), Err("Incomplete one-shot sync".into()));
        assert_eq!(world.files(1)[gap], b"new save");
        assert!(!world.cursors_aligned());
    }
    Ok(())
}

#[test]
fn a_deletion_before_capture_is_not_an_interrupted_rotation() -> Result<()> {
    let names = ["a.md", "b.md", "c.md"];
    for i in 0..names.len() {
        let mut world = World::pair()?;
        // The two equal files could imitate the first completed move.
        let mut files = names.map(|name| (name, b"Y".as_slice()));
        files[i].1 = b"X";
        world.seed(&files)?;
        rotate_names(&world, &names)?;
        world.interrupt(1, Fault::WriteError)?;
        assert_eq!(world.files(1).len(), 3);
        world.delete_unnoticed(1, names[(i + 2) % 3])?;
        let before = world.files(1);
        world.pull(1)?;
        assert_eq!(world.files(1), before);
        assert!(!world.cursors_aligned());
    }
    Ok(())
}

fn offline_rotation(world: &World, paths: &[&str]) -> Result<()> {
    world.rename(0, paths[0], "temp.md")?;
    for pair in paths.windows(2) {
        world.rename(0, pair[1], pair[0])?;
    }
    world.rename(0, "temp.md", paths.last().unwrap())
}

#[test]
fn offline_rotation_publishes_all_names_together() -> Result<()> {
    for count in [2, 3, 4, 10, 101] {
        let mut world = World::pair()?;
        let names: Vec<_> = (0..count).map(|i| format!("{i:03}.md")).collect();
        let paths: Vec<_> = names.iter().map(String::as_str).collect();
        let files: Vec<_> = paths.iter().map(|&p| (p, p.as_bytes())).collect();
        let ids = world.seed(&files)?;
        let before = world.writes();
        offline_rotation(&world, &paths)?;
        world.reopen(0)?;
        if count > 100 {
            // The first wire batch committed. The last name is still pending.
            world.interrupt_on(0, Request::Push, Fault::AfterCommit, 0)?;
            assert!(world.cursor() > before.0 && world.cursor() < before.0 + count as u64);
        }
        world.sync_in_order(0, 1)?;
        let expected: Vec<_> = paths
            .iter()
            .enumerate()
            .map(|(i, &path)| {
                let from = paths[(i + 1) % count];
                (path, from.as_bytes(), ids[from].as_str())
            })
            .collect();
        world.expect_histories(&expected)?;
        assert_eq!(world.writes().1, before.1);
        assert_eq!(world.cursor(), before.0 + count as u64);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn offline_rotation_watcher_propagates_without_manual_sync() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
    world.start_watching()?;
    offline_rotation(&world, &["a.md", "b.md"])?;
    world.run_until_idle()?;
    world.expect_histories(&[("a.md", b"B", &ids["b.md"]), ("b.md", b"A", &ids["a.md"])])?;
    world.stop_watching(0)?;
    world.stop_watching(1)?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn offline_rotation_survives_a_lost_commit_reply() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
    offline_rotation(&world, &["a.md", "b.md"])?;
    world.interrupt_on(0, Request::Push, Fault::AfterCommit, 0)?;
    assert_eq!(world.cursor(), 4);
    assert_eq!(world.files(0)["a.md"], b"B");
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[("a.md", b"B", &ids["b.md"]), ("b.md", b"A", &ids["a.md"])])?;
    assert_eq!(world.cursor(), 4);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn edited_rotation_applies_the_latest_bytes_with_each_identity() -> Result<()> {
    for both in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
        rotate_names(&world, &["a.md", "b.md"])?;
        world.write(0, "a.md", b"edited B")?;
        let a = if both { b"edited A".as_slice() } else { b"A" };
        if both {
            world.write(0, "b.md", a)?;
        }
        world.push(0)?;
        let before = world.writes();
        world.sync_once(1)?;
        world.expect_histories(&[
            ("a.md", b"edited B", &ids["b.md"]),
            ("b.md", a, &ids["a.md"]),
        ])?;
        assert_eq!(world.writes(), before);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn offline_rotation_carries_a_queued_edit_through_restart() -> Result<()> {
    for interrupt in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
        offline_rotation(&world, &["a.md", "b.md"])?;
        world.write(0, "a.md", b"edited B")?;
        world.reopen(0)?;
        if interrupt {
            world.interrupt_on(0, Request::Push, Fault::AfterCommit, 0)?;
        }
        world.sync_in_order(0, 1)?;
        world.expect_histories(&[
            ("a.md", b"edited B", &ids["b.md"]),
            ("b.md", b"A", &ids["a.md"]),
        ])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn edited_rotation_resumes_after_each_write_and_a_newer_revision() -> Result<()> {
    for skip in 0..4 {
        let mut world = World::pair()?;
        let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
        rotate_names(&world, &["a.md", "b.md"])?;
        world.write(0, "a.md", b"edited B")?;
        world.push(0)?;
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
        world.write(0, "a.md", b"newest B")?;
        world.push(0)?;
        world.sync_once(1)?;
        world.expect_histories(&[
            ("a.md", b"newest B", &ids["b.md"]),
            ("b.md", b"A", &ids["a.md"]),
        ])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_edited_rotation_preserves_the_local_edit_of_the_same_member() -> Result<()> {
    for skip in [None, Some(0), Some(1), Some(2), Some(3), Some(4)] {
        edited_members(false, false, skip, FollowUp::None)?;
    }
    Ok(())
}

#[test]
fn an_edited_rotation_can_merge_both_members_and_recognizes_identical_saves() -> Result<()> {
    for same in [false, true] {
        edited_members(true, same, None, FollowUp::None)?;
        for skip in 0..if same { 3 } else { 7 } {
            edited_members(true, same, Some(skip), FollowUp::None)?;
        }
    }
    Ok(())
}

#[test]
fn an_edited_rotation_can_follow_a_newer_rename_after_reopening() -> Result<()> {
    edited_members(true, false, Some(2), FollowUp::Rename)
}

#[test]
fn an_edited_rotation_can_revert_to_its_original_names_after_reopening() -> Result<()> {
    for skip in 0..7 {
        for follow_up in [FollowUp::Return, FollowUp::Rewrite(None)] {
            edited_members(true, false, Some(skip), follow_up)?;
        }
    }
    Ok(())
}

#[test]
fn an_edited_rotation_returns_after_an_intervening_content_change() -> Result<()> {
    edited_members(true, false, Some(2), FollowUp::Rewrite(None))?;
    for skip in 0..3 {
        edited_members(true, false, Some(2), FollowUp::Rewrite(Some(skip)))?;
        edited_members(false, false, Some(2), FollowUp::Rewrite(Some(skip)))?;
    }
    Ok(())
}

#[test]
fn an_edited_rotation_recovers_a_second_three_member_cycle() -> Result<()> {
    for skip in 0..4 {
        let mut world = World::pair()?;
        let paths = ["a.md", "b.md", "c.md"];
        let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B"), ("c.md", b"C")])?;
        for path in paths {
            world.write(1, path, format!("offline {path}").as_bytes())?;
        }
        rotate_names(&world, &paths)?;
        for path in paths {
            world.write(0, path, format!("online {path}").as_bytes())?;
        }
        world.push(0)?;
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 3)?;
        rotate_names(&world, &paths)?;
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
        world.sync_in_order(1, 0)?;
        let files = world.files(1);
        assert_eq!(files.len(), 6);
        let settled = world.expect_stable()?;
        for (i, path) in paths.into_iter().enumerate() {
            assert_eq!(
                files[path],
                format!("online {}", paths[(i + 1) % 3]).as_bytes()
            );
            assert_eq!(
                files
                    .values()
                    .filter(|bytes| **bytes == format!("offline {path}").as_bytes())
                    .count(),
                1
            );
            assert_eq!(settled[path], ids[paths[(i + 2) % 3]]);
        }
    }
    Ok(())
}

#[test]
fn an_edited_rotation_can_return_after_publishing_a_merge() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("a.md", b"draft"), ("b.md", b"B")])?;
    world.write(0, "a.md", b"a\nb\nc\n")?;
    world.push(0)?;
    world.pull_all()?;
    world.write(1, "a.md", b"mine\nb\nc\n")?;
    rotate_names(&world, &["a.md", "b.md"])?;
    world.write(0, "b.md", b"a\nb\ntheirs\n")?;
    world.push(0)?;
    world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 3)?;
    assert_eq!(world.files(1)["b.md"], b"mine\nb\ntheirs\n");
    rotate_names(&world, &["a.md", "b.md"])?;
    world.sync_in_order(1, 0)?;
    let settled = world.expect_files(&[("a.md", b"mine\nb\ntheirs\n"), ("b.md", b"B")])?;
    assert_eq!(settled, ids);
    world.expect_stable()?;
    Ok(())
}

enum FollowUp {
    None,
    Rename,
    Return,
    Rewrite(Option<u8>),
}

fn edited_members(both: bool, same: bool, skip: Option<u8>, follow_up: FollowUp) -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("a.md", b"A"), ("b.md", b"B")])?;
    world.write(
        1,
        "b.md",
        if same {
            b"edited B".as_slice()
        } else {
            b"offline B"
        },
    )?;
    if both {
        world.write(
            1,
            "a.md",
            if same {
                b"edited A".as_slice()
            } else {
                b"offline A"
            },
        )?;
    }
    rotate_names(&world, &["a.md", "b.md"])?;
    world.write(0, "a.md", b"edited B")?;
    if both {
        world.write(0, "b.md", b"edited A")?;
    }
    world.push(0)?;
    if let Some(skip) = skip {
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
    }
    let expected_b = if matches!(follow_up, FollowUp::Rewrite(_)) {
        world.write(0, "a.md", b"latest B")?;
        world.push(0)?;
        b"latest B"
    } else {
        b"edited B"
    };
    let (left, right) = match follow_up {
        FollowUp::Return | FollowUp::Rewrite(_) => {
            rotate_names(&world, &["a.md", "b.md"])?;
            if let FollowUp::Rewrite(Some(skip)) = follow_up {
                world.interrupt_on(1, Request::Pull, Fault::AfterWrite, skip)?;
            }
            ("b.md", "a.md")
        }
        FollowUp::Rename => {
            world.rename(0, "a.md", "c.md")?;
            world.push(0)?;
            world.rename(0, "b.md", "d.md")?;
            world.push(0)?;
            ("c.md", "d.md")
        }
        FollowUp::None => ("a.md", "b.md"),
    };
    world.sync_in_order(1, 0)?;
    let files = world.files(1);
    assert_eq!(
        files.len(),
        2 + if same {
            0
        } else if both {
            2
        } else {
            1
        }
    );
    assert_eq!(files[left], expected_b);
    assert_eq!(
        files[right],
        if both { b"edited A".as_slice() } else { b"A" }
    );
    if !same {
        assert_eq!(
            files
                .values()
                .filter(|b| b.as_slice() == b"offline B")
                .count(),
            1
        );
        if both {
            assert_eq!(
                files
                    .values()
                    .filter(|b| b.as_slice() == b"offline A")
                    .count(),
                1
            );
        }
    }
    let settled = world.expect_stable()?;
    assert_eq!(settled[left], ids["b.md"]);
    assert_eq!(settled[right], ids["a.md"]);
    Ok(())
}

#[test]
fn a_draft_can_return_from_a_deleted_name_before_sync() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("old.md", b"removed")])?;
    world.write(0, "new.md", b"draft")?;
    world.delete(0, "old.md")?;
    world.rename(0, "new.md", "old.md")?;
    world.rename(0, "old.md", "new.md")?;
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[("new.md", b"draft")])?;
    assert_ne!(ids["new.md"], original["old.md"]);
    assert_eq!(world.expect_stable()?, ids);
    Ok(())
}
