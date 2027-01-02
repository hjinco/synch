use super::*;
use crate::execution::{
    mutation::Writer,
    selection::{Marker, PullStore},
};

impl PullStore for Client {
    async fn markers(&self) -> Result<Vec<Marker>, String> {
        Ok(self.0.markers.borrow().clone())
    }
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, String> {
        let markers = self.0.markers.borrow();
        Ok(ids
            .iter()
            .map(|id| markers.iter().find(|m| m.entry_id == *id).cloned())
            .collect())
    }
    async fn save(&self, files: &[Marker]) -> Result<(), String> {
        if !self.0.deferred.get() {
            return Ok(());
        }
        let mut markers = self.0.markers.borrow_mut();
        markers.retain(|m| !files.iter().any(|other| other.entry_id == m.entry_id));
        markers.extend_from_slice(files);
        Ok(())
    }
    async fn remove(&self, ids: &[String]) -> Result<(), String> {
        self.0
            .markers
            .borrow_mut()
            .retain(|m| !ids.contains(&m.entry_id));
        Ok(())
    }
}

fn exclude(client: &Client, prefix: &str) {
    client.0.excluded.replace(vec![prefix.to_owned()]);
}

fn prepend_tombstone(reader: &Client, path: &str) {
    let mut deleted = tombstone(31);
    deleted["encryptedMetadata"] = json!(
        block_on(Local(reader).seal_draft(
            Revision {
                entry_id: id(3),
                revision: 2,
                op: Operation::Delete,
                content_ref: None,
            },
            &Metadata {
                path: path.into(),
                content_key_version: None,
                length: None,
                sha256: None,
            },
        ))
        .unwrap()
    );
    reader.0.server.pages.borrow_mut()[0]["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, deleted);
}

#[test]
fn untracked_nonportable_tombstone_does_not_block_following_file() {
    let reader = Client::scheduled_reader();
    let original = "parent/folder /note.md";
    let sibling = "parent/folder/note.md";
    for path in [original, sibling] {
        reader
            .writer()
            .files
            .borrow_mut()
            .insert(path.into(), b"keep".to_vec());
    }
    prepend_tombstone(&reader, original);

    block_on(reader.queue().pull(None)).unwrap();

    let files = reader.writer().files.borrow();
    assert_eq!(files.len(), 3);
    assert_eq!(files[original], b"keep");
    assert_eq!(files[sibling], b"keep");
    assert_eq!(files[PATH], b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 33);
    assert!(reader.0.markers.borrow().is_empty());
}

#[test]
fn nonportable_tombstone_does_not_retire_a_tracked_local_edit() {
    let reader = Client::scheduled_reader();
    reader.edit_at(id(3), "local.md", b"pending edit");
    let key = id(3).to_string();
    let before = reader.0.tables.get(&key).unwrap().state();
    prepend_tombstone(&reader, "parent/folder /note.md");

    assert!(
        block_on(reader.queue().pull(None))
            .unwrap_err()
            .contains("Invalid block path")
    );
    assert_eq!(reader.0.tables.get(&key).unwrap().state(), before);
    assert_eq!(reader.writer().files.borrow()["local.md"], b"pending edit");
    assert_eq!(reader.0.cursor.get(), 0);
}

#[test]
fn malformed_tombstone_still_rejects_the_page() {
    let reader = Client::scheduled_reader();
    prepend_tombstone(&reader, "parent/../folder /note.md");

    assert!(
        block_on(reader.queue().pull(None))
            .unwrap_err()
            .contains("Invalid block path")
    );
    assert_eq!(reader.0.cursor.get(), 0);
    assert!(reader.writer().files.borrow().is_empty());
}

#[test]
fn replay_requests_only_the_deferred_id_at_the_checkpoint_after_restart() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    exclude(&reader, "notes/");
    for (base, bytes) in [(0, b"first".as_slice()), (1, b"latest".as_slice())] {
        sender.push(base, bytes).unwrap();
        server.page(33 + base, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 33 + base);
        let markers = reader.0.markers.borrow();
        assert_eq!(markers.len(), 1);
        assert_eq!(markers[0].path, PATH);
        assert_eq!(markers[0].revision, base + 1);
        assert_eq!(server.gets.get(), 0);
    }
    let next = Client::new(&server);
    next.0.cursor.set(reader.0.cursor.get());
    next.0.markers.replace(reader.0.markers.take());
    server.page(34, false);
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    let requests = server.requests.borrow();
    assert_eq!(requests[2]["sinceCursor"], 34);
    assert_eq!(requests[3]["sinceCursor"], 0);
    assert_eq!(requests[3]["entryIds"], json!([id(2)]));
    assert_eq!(requests[3]["targetCursor"], 34);
    assert_eq!(server.gets.get(), 1);
    assert!(next.0.markers.borrow().is_empty());
}

#[test]
fn newer_incremental_revision_supersedes_a_marker_without_an_extra_request() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    exclude(&reader, "notes/");
    sender.push(0, b"first").unwrap();
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    reader.0.excluded.borrow_mut().clear();
    sender.push(1, b"second").unwrap();
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 34);
    assert!(reader.0.markers.borrow().is_empty());
    assert_eq!(reader.received(), b"second");
    assert_eq!(server.requests.borrow().len(), 2);
}

#[test]
fn replay_retries_without_overwriting_an_untracked_file_or_advancing_on_missing_ids() {
    let reader = Client::scheduled_reader();
    let server = &reader.0.server;
    exclude(&reader, "notes/");
    block_on(reader.queue().pull(None)).unwrap();
    reader.0.excluded.borrow_mut().clear();
    server.page(34, false);
    server.page(34, false);
    assert!(block_on(reader.queue().pull(None)).is_err());
    assert_eq!(reader.0.cursor.get(), 33);
    reader.write(b"local");
    let mut queue = reader.queue();
    queue.read_only = true;
    queue.selection = reader.0.selection.begin(Some((0, 1)));
    server.page(33, false);
    server.page(33, true);
    assert!(
        block_on(queue.pull(None))
            .unwrap_err()
            .contains("Pull incomplete")
    );
    assert_eq!(reader.received(), b"local");
    assert_eq!(reader.0.markers.borrow().len(), 1);
    assert!(queue.selection.needs_scan());
    reader.writer().files.borrow_mut().remove(PATH);
    server.page(33, false);
    server.page(33, true);
    block_on(queue.pull(None)).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert!(reader.0.markers.borrow().is_empty());
}

#[test]
fn marker_rejects_an_older_revision_even_without_an_installed_base() {
    let reader = Client::scheduled_reader();
    reader.0.markers.borrow_mut().push(Marker {
        entry_id: id(2).to_string(),
        path: PATH.into(),
        revision: 2,
    });
    assert!(block_on(reader.queue().pull(None)).is_err());
    assert_eq!(reader.0.markers.borrow()[0].revision, 2);
    assert_eq!(reader.0.cursor.get(), 0);
    assert_eq!(reader.0.server.gets.get(), 0);
}

#[test]
fn a_deferred_tombstone_updates_the_base_only_when_the_marker_clears() {
    let (sender, reader) = changes::pair();
    let server = &sender.0.server;
    exclude(&reader, "notes/");
    sender.change(None);
    block_on(sender.queue().push(vec![], || false)).unwrap();
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert!(!reader.state().base.deleted);
    assert_eq!(reader.0.markers.borrow()[0].revision, 2);
    reader.0.excluded.borrow_mut().clear();
    server.page(34, false);
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert!(reader.0.markers.borrow().is_empty());
    assert!(reader.state().base.deleted);
}

#[test]
fn excluding_a_priority_entry_preserves_its_exact_mutation() {
    let client = Client::new(&Rc::default());
    client.edit(b"private");
    client.edit_at(id(3), "visible.md", b"public");
    let pending = client.state().dirty.unwrap();
    exclude(&client, "notes/");
    client.0.server.page(0, false);
    let result = block_on(client.queue().push(vec![id(2).to_string()], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(client.state().dirty, Some(pending));
    assert_eq!(client.0.server.commit.borrow()["entryId"], json!(id(3)));
    client.0.excluded.borrow_mut().clear();
    client.0.server.page(33, false);
    let result = block_on(client.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(client.state().dirty.is_none());
}
