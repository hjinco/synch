use super::*;
use crate::store::fixture::block_on;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

#[derive(Default)]
struct Disk {
    files: RefCell<HashMap<String, Vec<u8>>>,
    dirs: RefCell<Vec<String>>,
    text_writes: Cell<usize>,
    conditional: Cell<bool>,
    race: Cell<bool>,
}

impl Writer for Disk {
    type Error = String;
    type Bytes = Vec<u8>;
    type Text = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn protected(&self, path: &str) -> Result<bool, String> {
        Ok(path.starts_with(".settings/private/"))
    }
    fn decode(bytes: &Vec<u8>) -> Option<String> {
        String::from_utf8(bytes.clone()).ok()
    }
    async fn exists(&self, path: &str) -> Result<bool, String> {
        Ok(self.files.borrow().contains_key(path) || self.dirs.borrow().iter().any(|p| p == path))
    }
    async fn mkdir(&self, path: &str) -> Result<(), String> {
        self.dirs.borrow_mut().push(path.into());
        Ok(())
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        Ok(self.files.borrow()[path].clone())
    }
    async fn binary(&self, path: &str, bytes: &Vec<u8>) -> Result<(), String> {
        self.files.borrow_mut().insert(path.into(), bytes.clone());
        Ok(())
    }
    async fn text(&self, path: &str, text: &String) -> Result<(), String> {
        self.text_writes.set(self.text_writes.get() + 1);
        self.files
            .borrow_mut()
            .insert(path.into(), text.as_bytes().to_vec());
        Ok(())
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        let mut files = self.files.borrow_mut();
        let bytes = files.remove(from).unwrap();
        files.insert(to.into(), bytes);
        Ok(())
    }
    async fn remove(&self, path: &str) -> Result<(), String> {
        self.files.borrow_mut().remove(path).unwrap();
        Ok(())
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, _: &str) -> Result<Option<bool>, String> {
        if !self.conditional.get() {
            return Ok(None);
        }
        if self.race.replace(false) {
            self.files
                .borrow_mut()
                .insert(path.into(), b"editor".to_vec());
        }
        if self.exists(path).await? {
            return Ok(Some(false));
        }
        self.binary(path, bytes).await?;
        Ok(Some(true))
    }
    async fn replace(
        &self,
        _: &str,
        _: &Expected<'_, Vec<u8>, String>,
        _: &String,
    ) -> Result<Option<bool>, String> {
        Ok(self.conditional.get().then_some(false))
    }
}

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
