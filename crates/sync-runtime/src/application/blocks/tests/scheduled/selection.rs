use super::*;
use crate::{application::pull::PullStore, pull::Marker};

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

#[test]
fn reinclude_after_restart_replays_the_latest_revision_at_the_same_cursor() {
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
        assert!(reader.writer().files.borrow().is_empty());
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
    assert_eq!(next.received(), b"latest");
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
fn excluded_tombstone_does_not_delete_until_reincluded() {
    let (sender, reader) = changes::pair();
    let server = &sender.0.server;
    exclude(&reader, "notes/");
    sender.change(None);
    block_on(sender.queue().push(vec![], || false)).unwrap();
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"initial");
    assert_eq!(reader.0.markers.borrow()[0].revision, 2);
    reader.0.excluded.borrow_mut().clear();
    server.page(34, false);
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert!(reader.writer().files.borrow().is_empty());
    assert!(reader.0.markers.borrow().is_empty());
    assert!(reader.state().base.deleted);
}

#[test]
fn excluded_pending_edits_stay_queued_while_other_files_upload() {
    let client = Client::new(&Rc::default());
    client.edit(b"private");
    client.edit_at(id(3), "visible.md", b"public");
    exclude(&client, "notes/");
    client.0.server.page(0, false);
    let result = block_on(client.queue().push(vec![id(2).to_string()], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(client.state().dirty.is_some());
    assert_eq!(client.0.server.commit.borrow()["entryId"], json!(id(3)));
    client.0.excluded.borrow_mut().clear();
    client.0.server.page(33, false);
    let result = block_on(client.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(client.state().dirty.is_none());
}
