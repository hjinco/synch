use super::*;
use crate::test_support::{
    MemoryWriter,
    encrypted::{digest, verified},
    run,
};
use sync_content::ports;
use sync_resources::memory::{ByteBudget, ContentReservation};

#[test]
fn buffered_hosts_defer_writes_and_keep_markdown_handling_at_publication() {
    let writer = MemoryWriter::default();
    let content = verified(b"first\r\n");
    let stage = || run(writer.stage_verified("docs/note.md", &content)).unwrap();
    drop(stage());
    assert!(writer.files.borrow().is_empty());
    assert!(writer.dirs.borrow().is_empty());

    let prepared = stage();
    assert_eq!(run(prepared.publish(Publish::Create("journal"))), Ok(true));
    assert_eq!(writer.files.borrow()["docs/note.md"], b"first\r\n");
    assert_eq!(writer.text_writes.get(), 1);
    let prepared = stage();
    run(writer.binary("docs/note.md", &b"edit".to_vec())).unwrap();
    assert_eq!(run(prepared.publish(Publish::Create("journal"))), Ok(false));
    assert_eq!(writer.files.borrow()["docs/note.md"], b"edit");
    assert_eq!(writer.text_writes.get(), 1);
}

#[test]
fn create_needs_no_local_reader_and_preserves_a_competing_file() {
    let writer = MemoryWriter::default();
    writer.conditional.set(true);
    let content = verified(b"download");
    let create = |path| {
        run(ContentInstaller {
            writer: &writer,
            path,
            content: &content,
        }
        .create("operation"))
    };
    assert_eq!(create("new.bin"), Ok(true));
    writer.race.set(true);
    assert_eq!(create("occupied.bin"), Ok(false));
    assert_eq!(writer.files.borrow()["new.bin"], b"download");
    assert_eq!(writer.files.borrow()["occupied.bin"], b"editor");
    assert!(create(".git/config").is_err());
}

struct Local<'a>(&'a MemoryWriter);
impl ports::Hash for Local<'_> {
    type Bytes = Vec<u8>;
    type Error = String;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        Ok((digest(&bytes), bytes))
    }
}
impl ports::Read for Local<'_> {
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        assert!(
            sync_rules::supports_text_replacement(path),
            "only text comparisons need the original bytes"
        );
        self.0.read(path).await
    }
}
impl VaultContent for Local<'_> {
    type Reservation = ContentReservation<Vec<u8>, String>;
    async fn exists(&self, path: &str) -> Result<bool, String> {
        self.0.exists(path).await
    }
    async fn size(&self, path: &str) -> Result<f64, String> {
        Ok(self.0.files.borrow()[path].len() as f64)
    }
    async fn hash_file(&self, path: &str, _: &Self::Reservation) -> Result<String, String> {
        Ok(digest(&self.0.files.borrow()[path]))
    }
    fn comparable(&self, _: &Vec<u8>, _: &str) -> Result<bool, String> {
        Ok(true)
    }
}

#[test]
fn binary_install_preserves_edits_made_while_staging_including_markdown_fallback() {
    use futures_util::FutureExt;

    let writer = MemoryWriter::default();
    let local = Local(&writer);
    let budget = ByteBudget::new(None, str::to_owned).unwrap();
    let content = verified(&[0xff]);
    let expected = digest(b"original");
    for path in ["note.md", "attachment.bin"] {
        let grant = run(budget.request(512.)).unwrap();
        run(writer.binary(path, &b"original".to_vec())).unwrap();
        writer.pause_staging.set(true);
        let installer = ContentInstaller {
            writer: &writer,
            path,
            content: &content,
        };
        let mut install = std::pin::pin!(installer.replace_if_unchanged(&local, &grant, &expected));
        assert!(install.as_mut().now_or_never().is_none());
        assert_eq!(writer.files.borrow()[path], b"original");
        run(writer.binary(path, &b"editor".to_vec())).unwrap();
        assert_eq!(run(install), Ok(false));
        assert_eq!(writer.files.borrow()[path], b"editor");
    }
}

#[test]
fn replacement_rechecks_the_local_hash_and_respects_a_declined_write() {
    let writer = MemoryWriter::default();
    let local = Local(&writer);
    let content = verified(b"remote");
    let budget = ByteBudget::new(None, str::to_owned).unwrap();
    let grant = run(budget.request(512.)).unwrap();
    let replace = |path, expected: &[u8]| {
        run(ContentInstaller {
            writer: &writer,
            path,
            content: &content,
        }
        .replace_if_unchanged(&local, &grant, &digest(expected)))
    };
    assert_eq!(replace("a.md", b"original"), Ok(false));
    run(writer.binary("a.md", &b"editor".to_vec())).unwrap();
    assert_eq!(replace("a.md", b"original"), Ok(false));
    writer.conditional.set(true);
    assert_eq!(replace("a.md", b"editor"), Ok(false));
    assert_eq!(writer.files.borrow()["a.md"], b"editor");
    writer.conditional.set(false);
    assert_eq!(replace("a.md", b"editor"), Ok(true));
    assert_eq!(writer.files.borrow()["a.md"], b"remote");
    assert_eq!(writer.text_writes.get(), 1);

    // A Markdown path may contain binary data. The fallback must still
    // recheck the old content and publish the verified bytes unchanged.
    let binary = verified(&[0xff, 0xfe]);
    let fallback = |expected: &[u8]| {
        run(ContentInstaller {
            writer: &writer,
            path: "a.md",
            content: &binary,
        }
        .replace_if_unchanged(&local, &grant, &digest(expected)))
    };
    assert_eq!(fallback(b"stale"), Ok(false));
    assert_eq!(writer.files.borrow()["a.md"], b"remote");
    assert_eq!(fallback(b"remote"), Ok(true));
    assert_eq!(writer.files.borrow()["a.md"], [0xff, 0xfe]);
    assert_eq!(writer.text_writes.get(), 1);

    run(writer.binary("a.bin", &b"old".to_vec())).unwrap();
    assert_eq!(replace("a.bin", b"changed"), Ok(false));
    assert_eq!(writer.files.borrow()["a.bin"], b"old");
    assert_eq!(replace("a.bin", b"old"), Ok(true));
    assert_eq!(writer.files.borrow()["a.bin"], b"remote");
    assert_eq!(writer.text_writes.get(), 1);
}

#[test]
fn cancellation_during_staging_never_publishes_the_download() {
    use futures_util::FutureExt;

    let writer = MemoryWriter::default();
    let content = verified(b"download");
    let path = "file.bin";
    run(writer.binary(path, &b"local".to_vec())).unwrap();
    let installer = || ContentInstaller {
        writer: &writer,
        path,
        content: &content,
    };
    writer.pause_staging.set(true);
    assert!(installer().write_replica().now_or_never().is_none());
    assert_eq!(writer.files.borrow()[path], b"local");

    assert_eq!(run(installer().write_replica()), Ok(true));
    assert_eq!(writer.files.borrow()[path], b"download");
}

#[test]
fn insufficient_memory_for_a_text_snapshot_leaves_the_file_intact() {
    let writer = MemoryWriter::default();
    let local = Local(&writer);
    let path = "file.md";
    run(writer.binary(path, &b"local".to_vec())).unwrap();
    let budget = ByteBudget::bounded(40, str::to_owned).unwrap();
    let grant = run(budget.request(32.)).unwrap();
    let content = verified(b"remote");
    let installer = ContentInstaller {
        writer: &writer,
        path,
        content: &content,
    };
    assert!(run(installer.replace_if_unchanged(&local, &grant, &digest(b"local"))).is_err());
    assert_eq!(writer.files.borrow()[path], b"local");
    assert_eq!(writer.text_writes.get(), 0);
    assert_eq!(budget.usage().retained, 0.);
}
