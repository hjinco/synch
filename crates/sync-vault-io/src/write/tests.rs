use super::*;
use crate::test_support::{MemoryWriter as Disk, run};

#[test]
fn writes_only_valid_markdown_as_text_and_creates_missing_parents_in_order() {
    let io = Disk::default();
    let body = "\u{feff}note\r\n".as_bytes().to_vec();
    run(write(&io, "a/b/n.MD", &body)).unwrap();
    run(write(&io, "a/b/raw.md", &vec![255])).unwrap();
    run(write(&io, "a/settings.json", &body)).unwrap();
    assert_eq!(*io.dirs.borrow(), ["a", "a/b"]);
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/b/n.MD"], body);
    assert_eq!(io.files.borrow()["a/b/raw.md"], [255]);
    assert!(run(remove(&io, "a/settings.json")).unwrap());
    assert!(!run(remove(&io, "a/settings.json")).unwrap());
}

#[test]
fn initial_text_writes_preserve_bare_markdown_suffix_behavior() {
    let io = Disk::default();
    let body = b"contents".to_vec();
    run(write(&io, "a/.MD", &body)).unwrap();
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/.MD"], body);
    run(write(&io, "a/note.txt", &body)).unwrap();
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/note.txt"], body);
}

#[test]
fn rejects_reserved_and_host_protected_paths_before_any_mutation() {
    let io = Disk::default();
    let body = b"contents".to_vec();
    for path in [".git/config", "a/.SyNcH/db", ".settings/private/state"] {
        assert!(run(write(&io, path, &body)).is_err());
        assert!(run(binary(&io, path, &body)).is_err());
        assert!(run(create(&io, path, &body, "id")).is_err());
        assert!(run(replace(&io, path, Expected::Bytes(&body), &body)).is_err());
        assert!(run(respell(&io, path, "file")).is_err());
        assert!(run(respell(&io, "file", path)).is_err());
        assert!(run(rename(&io, path, "new/file")).is_err());
        assert!(run(rename(&io, "file", path)).is_err());
        assert!(run(remove(&io, path)).is_err());
    }
    assert!(io.dirs.borrow().is_empty());
    assert!(io.files.borrow().is_empty());
}

#[test]
fn rename_creates_parents_but_respell_leaves_directory_spelling_alone() {
    let io = Disk::default();
    run(binary(&io, "old.md", &vec![1])).unwrap();
    run(rename(&io, "old.md", "folder/new.md")).unwrap();
    run(respell(&io, "folder/new.md", "Folder/New.md")).unwrap();
    assert_eq!(*io.dirs.borrow(), ["folder"]);
    assert_eq!(io.files.borrow()["Folder/New.md"], [1]);
}

#[test]
fn fallback_compares_every_byte_and_never_installs_invalid_merge_text() {
    let io = Disk::default();
    let original = vec![b'a'; 20_000];
    let mut changed = original.clone();
    changed[19_999] = b'b';
    let merged = b"merged".to_vec();
    run(binary(&io, "note.md", &original)).unwrap();
    assert!(!run(replace(&io, "note.md", Expected::Bytes(&changed), &merged)).unwrap());
    assert!(
        run(replace(
            &io,
            "note.md",
            Expected::Bytes(&original),
            &vec![255]
        ))
        .is_err()
    );
    assert_eq!(io.files.borrow()["note.md"], original);
    assert!(run(replace(&io, "note.md", Expected::Bytes(&original), &merged)).unwrap());
    assert!(!run(create(&io, "note.md", &original, "id")).unwrap());
    assert_eq!(io.files.borrow()["note.md"], merged);
}

#[test]
fn declined_conditional_replace_never_falls_back_to_a_plain_write() {
    let io = Disk::default();
    io.conditional.set(true);
    let original = b"original".to_vec();
    run(binary(&io, "note.md", &original)).unwrap();
    assert!(
        !run(replace(
            &io,
            "note.md",
            Expected::Bytes(&original),
            &b"new".to_vec()
        ))
        .unwrap()
    );
    assert_eq!(io.text_writes.get(), 0);
}

#[test]
fn competing_creation_keeps_both_files_and_reads_the_source_once() {
    let io = Disk::default();
    io.conditional.set(true);
    io.race.set(true);
    let at = LocalTime {
        year: 2026,
        month: 1,
        day: 2,
        hour: 3,
        minute: 4,
        second: 5,
    };
    let copy = run(conflict_copy(&io, "note.md", at, "id", async || {
        Ok(vec![255])
    }))
    .unwrap();
    assert_eq!(copy, "note.sync-conflict-20260102-030405-2.md");
    assert_eq!(
        io.files.borrow()["note.sync-conflict-20260102-030405.md"],
        b"editor"
    );
    assert_eq!(io.files.borrow()[&copy], [255]);
}

#[test]
fn final_checks_can_decline_fail_or_suspend_without_moving_or_deleting() {
    use futures_util::FutureExt;

    let io = Disk::default();
    let from = "note.md";
    let to = "folder/note.md";
    run(binary(&io, from, &b"original".to_vec())).unwrap();

    // The last check must see everything done during asynchronous preparation.
    let moved = run(rename_if(&io, from, to, async || {
        assert_eq!(*io.dirs.borrow(), ["folder"]);
        io.binary(to, &b"editor".to_vec()).await?;
        Ok(false)
    }));
    assert_eq!(moved, Ok(false));
    assert_eq!(run(remove_if(&io, from, async || Ok(false))), Ok(false));

    let stale = async || Err("stale".to_owned());
    assert_eq!(run(rename_if(&io, from, to, stale)), Err("stale".into()));
    assert_eq!(run(remove_if(&io, from, stale)), Err("stale".into()));
    let wait = async || std::future::pending().await;
    assert!(rename_if(&io, from, to, wait).now_or_never().is_none());
    assert!(remove_if(&io, from, wait).now_or_never().is_none());

    assert_eq!(io.files.borrow()[from], b"original");
    assert_eq!(io.files.borrow()[to], b"editor");
    for missing in ["", "missing.md"] {
        assert_eq!(run(remove_if(&io, missing, stale)), Ok(false));
    }
}

#[test]
fn declined_create_is_final_even_if_the_path_appears_vacant() {
    let io = Disk::default();
    io.conditional.set(true);
    io.decline_create.set(true);
    let bytes = b"content".to_vec();
    assert_eq!(run(create(&io, "note.md", &bytes, "copy")), Ok(false));
    assert!(io.files.borrow().is_empty());

    // A host without conditional support still creates an exact binary copy.
    io.conditional.set(false);
    assert_eq!(run(create(&io, "note.md", &bytes, "copy")), Ok(true));
    assert_eq!(io.files.borrow()["note.md"], bytes);
    assert_eq!(io.text_writes.get(), 0);
}

#[test]
fn fallback_text_comparison_preserves_bom_and_line_endings() {
    let io = Disk::default();
    let path = "note.md";
    let original = "\u{feff}한글\r\n".to_owned();
    let update = b"updated".to_vec();
    let replace_text =
        |expected: &String| run(replace(&io, path, Expected::Text(expected), &update));
    assert_eq!(replace_text(&original), Ok(false));
    run(binary(&io, path, &original.as_bytes().to_vec())).unwrap();
    assert_eq!(replace_text(&"한글\r\n".to_owned()), Ok(false));
    assert_eq!(replace_text(&"\u{feff}한글\n".to_owned()), Ok(false));
    assert_eq!(io.files.borrow()[path], original.as_bytes());
    assert_eq!(replace_text(&original), Ok(true));
    assert_eq!(io.files.borrow()[path], update);
    assert_eq!(io.text_writes.get(), 1);
}
