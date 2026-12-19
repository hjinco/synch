use super::*;
use crate::{store::fixture::block_on, test_support::writer::MemoryWriter as Disk};
#[test]
fn writes_only_valid_markdown_as_text_and_creates_missing_parents_in_order() {
    let io = Disk::default();
    let body = "\u{feff}note\r\n".as_bytes().to_vec();
    block_on(write(&io, "a/b/n.MD", &body)).unwrap();
    block_on(write(&io, "a/b/raw.md", &vec![255])).unwrap();
    block_on(write(&io, "a/settings.json", &body)).unwrap();
    assert_eq!(*io.dirs.borrow(), ["a", "a/b"]);
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/b/n.MD"], body);
    assert_eq!(io.files.borrow()["a/b/raw.md"], [255]);
    assert!(block_on(remove(&io, "a/settings.json")).unwrap());
    assert!(!block_on(remove(&io, "a/settings.json")).unwrap());
}

#[test]
fn initial_text_writes_preserve_bare_markdown_suffix_behavior() {
    let io = Disk::default();
    let body = b"contents".to_vec();
    block_on(write(&io, "a/.MD", &body)).unwrap();
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/.MD"], body);
    block_on(write(&io, "a/note.txt", &body)).unwrap();
    assert_eq!(io.text_writes.get(), 1);
    assert_eq!(io.files.borrow()["a/note.txt"], body);
}

#[test]
fn validates_both_rename_paths_before_creating_directories() {
    let io = Disk::default();
    for path in [".git/config", "a/.synch/db", ".settings/private/state"] {
        assert!(block_on(write(&io, path, &vec![])).is_err());
        assert!(block_on(rename(&io, path, "new/file")).is_err());
        assert!(block_on(rename(&io, "file", path)).is_err());
        assert!(block_on(remove(&io, path)).is_err());
    }
    assert!(io.dirs.borrow().is_empty());
    block_on(binary(&io, "old.md", &vec![1])).unwrap();
    block_on(rename(&io, "old.md", "folder/new.md")).unwrap();
    block_on(respell(&io, "folder/new.md", "Folder/New.md")).unwrap();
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
    block_on(binary(&io, "note.md", &original)).unwrap();
    assert!(!block_on(replace(&io, "note.md", Expected::Bytes(&changed), &merged)).unwrap());
    assert!(
        block_on(replace(
            &io,
            "note.md",
            Expected::Bytes(&original),
            &vec![255]
        ))
        .is_err()
    );
    assert_eq!(io.files.borrow()["note.md"], original);
    assert!(block_on(replace(&io, "note.md", Expected::Bytes(&original), &merged)).unwrap());
    assert!(!block_on(create(&io, "note.md", &original, "id")).unwrap());
    assert_eq!(io.files.borrow()["note.md"], merged);
}

#[test]
fn declined_conditional_replace_never_falls_back_to_a_plain_write() {
    let io = Disk::default();
    io.conditional.set(true);
    let original = b"original".to_vec();
    block_on(binary(&io, "note.md", &original)).unwrap();
    assert!(
        !block_on(replace(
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
    let copy = block_on(conflict_copy(&io, "note.md", at, "id", async || {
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
fn utf8_validation_reads_host_bytes_in_bounded_windows() {
    struct Buffer(Vec<u8>);
    impl Bytes for Buffer {
        fn len(&self) -> usize {
            self.0.len()
        }
        fn read(&self, offset: usize, out: &mut [u8]) {
            assert!(out.len() <= 8192);
            out.copy_from_slice(&self.0[offset..offset + out.len()]);
        }
        fn from_vec(bytes: Vec<u8>) -> Self {
            Self(bytes)
        }
        fn to_vec(&self) -> Vec<u8> {
            panic!("unexpected whole-file copy")
        }
    }
    for prefix in [8192 - 3, 8192 - 2, 8192 - 1, 8192] {
        for end in ["é", "한", "🙂"] {
            let mut bytes = vec![b'a'; prefix];
            bytes.extend_from_slice(end.as_bytes());
            assert!(valid_utf8(&Buffer(bytes.clone())));
            bytes.pop();
            assert!(!valid_utf8(&Buffer(bytes.clone())));
            bytes.push(b'x');
            assert!(!valid_utf8(&Buffer(bytes)));
        }
    }
    assert!(valid_utf8(&Buffer(vec![b'a'; 8 * 1024 * 1024])));
}
