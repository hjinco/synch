//! Stable, sequential reads on a blocking worker. Keep one open file throughout
//! a read and check its identity again before returning any result.
use super::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use sync_content::stream::{RangeSource, SequentialSource, read_chunks};

fn snapshot_error(error: io::Error) -> Error {
    if missing(&error) {
        Error::StaleLocal
    } else {
        error.into()
    }
}
fn open_regular(path: PathBuf) -> Result<(same_file::Handle, fs::Metadata)> {
    if !path.symlink_metadata().map_err(snapshot_error)?.is_file() {
        return Err(Error::StaleLocal);
    }
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A FIFO or link can replace the regular file between stat and open.
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(snapshot_error)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(Error::StaleLocal);
    }
    Ok((same_file::Handle::from_file(file)?, metadata))
}
// Re-resolve the path at each check. An editor can replace the directory
// entry while the open file still has the expected size and timestamp.
fn check_identity(open: &same_file::Handle, path: PathBuf) -> Result<()> {
    #[cfg(unix)]
    let same = {
        use std::os::unix::fs::MetadataExt;
        let current = path.symlink_metadata().map_err(snapshot_error)?;
        open.dev() == current.dev() && open.ino() == current.ino()
    };
    #[cfg(not(unix))]
    let same = *open == open_regular(path)?.0;
    if !same {
        return Err(Error::StaleLocal);
    }
    Ok(())
}

/// Hold the inode across capture of the original. Hashing verifies bytes;
/// checking the open file and its name again guards the publication step.
pub(super) struct Capture {
    file: same_file::Handle,
    before: fs::Metadata,
}
impl Capture {
    pub(super) fn open(path: &Path) -> Result<Self> {
        let (file, before) = open_regular(path.to_owned())?;
        Ok(Self { file, before })
    }

    pub(super) fn file(&self) -> &fs::File {
        self.file.as_file()
    }

    pub(super) fn check(&self, path: &Path) -> Result<()> {
        let after = self.file.as_file().metadata()?;
        if after.len() != self.before.len() || after.modified()? != self.before.modified()? {
            return Err(Error::StaleLocal);
        }
        check_identity(&self.file, path.to_owned())
    }

    pub(super) fn hash(&mut self, path: &Path) -> Result<String> {
        let mut digest = Sha256::new();
        let count = io::copy(
            &mut self.file.as_file_mut().take(self.before.len()),
            &mut digest,
        )?;
        if count != self.before.len() {
            return Err(Error::StaleLocal);
        }
        self.check(path)?;
        Ok(format!("{:x}", digest.finalize()))
    }
}

pub(super) fn captured_hash(path: &Path) -> Result<String> {
    Capture::open(path)?.hash(path)
}

pub(crate) struct Source {
    vault: Vault,
    path: String,
    file: same_file::Handle,
    before: fs::Metadata,
}

impl SequentialSource for Source {
    type Error = Error;
    fn length(&self) -> u64 {
        self.before.len()
    }
    fn check_identity(&self) -> Result<()> {
        let after = self.file.as_file().metadata()?;
        if after.len() != self.before.len() || after.modified()? != self.before.modified()? {
            return Err(Error::StaleLocal);
        }
        check_identity(&self.file, self.vault.target(&self.path)?)
    }
    fn read_next(&mut self, buffer: &mut [u8]) -> Result<usize> {
        if buffer.is_empty() {
            return Err(Self::invalid("Empty read buffer"));
        }
        read_retry(self.file.as_file_mut(), buffer)
    }
    fn changed() -> Error {
        Error::StaleLocal
    }
    fn invalid(message: &str) -> Error {
        Error::Local(message.into())
    }
}

impl RangeSource for Source {
    fn read_range(&mut self, offset: u64, buffer: &mut [u8]) -> Result<()> {
        if offset
            .checked_add(buffer.len() as u64)
            .is_none_or(|end| end > self.length())
        {
            return Err(Error::Local("Range exceeds source length".into()));
        }
        self.check_identity()?;
        read_range_at(self.file.as_file_mut(), self.before.len(), offset, buffer)?;
        self.check_identity()
    }
}

fn read_range_at(
    file: &mut (impl Read + Seek),
    length: u64,
    offset: u64,
    buffer: &mut [u8],
) -> Result<()> {
    // A direct upload can use a single range without a sequential scan.
    // Require EOF on that handle even when stat still reports the old size.
    let whole = offset == 0 && buffer.len() as u64 == length;
    let cursor = file.stream_position()?;
    let result = file
        .seek(SeekFrom::Start(offset))
        .map_err(Error::from)
        .and_then(|_| read_exact_bytes(file, buffer, whole));
    file.seek(SeekFrom::Start(cursor))?;
    result
}

fn read_exact_bytes(reader: &mut impl Read, buffer: &mut [u8], require_eof: bool) -> Result<()> {
    match reader.read_exact(buffer) {
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Err(Error::StaleLocal),
        result => result?,
    }
    if require_eof && read_retry(reader, &mut [0])? != 0 {
        return Err(Error::StaleLocal);
    }
    Ok(())
}

impl Vault {
    pub(crate) fn open_source(&self, path: &str, expected: Option<Stat>) -> Result<Source> {
        let (file, before) = open_regular(self.target(path)?)?;
        if before.len() > sync_platform::MAX_SAFE_INTEGER {
            return Err(Error::Local("Invalid source length".into()));
        }
        if let Some(listed) = expected {
            let current = stat(&before)?;
            if current.mtime != listed.mtime || current.size != listed.size {
                return Err(Error::StaleLocal);
            }
            check_identity(&file, self.target(path)?)?;
        }
        Ok(Source {
            vault: self.clone(),
            path: path.into(),
            file,
            before,
        })
    }

    /// Open a bounded local source. Hold the file identity across range reads
    /// and a sequential pass, without reopening between chunks.
    pub fn source<'a>(
        &'a self,
        path: &'a str,
        expected: Option<Stat>,
    ) -> Result<impl RangeSource<Error = Error> + 'a> {
        self.open_source(path, expected)
    }

    pub fn hash(&self, path: &str, expected: Stat) -> Result<String> {
        self.digest(path, Some(expected), || Ok(()))
            .map(|(hash, _)| hash)
    }

    pub(crate) const DIGEST_WINDOW: usize = 16 * 1024;

    pub(crate) fn digest(
        &self,
        path: &str,
        expected: Option<Stat>,
        check: impl Fn() -> Result<()>,
    ) -> Result<(String, u64)> {
        self.scan_digest(path, expected, check, false)
            .map(|(hash, bytes, _, _)| (hash, bytes))
    }

    pub(crate) fn scan_digest(
        &self,
        path: &str,
        expected: Option<Stat>,
        check: impl Fn() -> Result<()>,
        measure: bool,
    ) -> Result<(String, u64, f64, f64)> {
        use std::time::Instant;
        let started = measure.then(Instant::now);
        let mut cpu = std::time::Duration::ZERO;
        let mut digest = Sha256::new();
        let mut buffer = [0; Self::DIGEST_WINDOW];
        check()?;
        let len = read_chunks(&mut self.source(path, expected)?, &mut buffer, |bytes| {
            check()?;
            let start = measure.then(Instant::now);
            digest.update(bytes);
            if let Some(start) = start {
                cpu += start.elapsed();
            }
            Ok(())
        })?;
        let start = measure.then(Instant::now);
        let hash = format!("{:x}", digest.finalize());
        if let Some(start) = start {
            cpu += start.elapsed();
        }
        let read = started
            .map(|s| s.elapsed().saturating_sub(cpu))
            .unwrap_or_default();
        Ok((
            hash,
            len,
            read.as_secs_f64() * 1000.,
            cpu.as_secs_f64() * 1000.,
        ))
    }

    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.read_snapshot(path, None)
    }

    pub(crate) fn read_snapshot(&self, path: &str, admitted: Option<Stat>) -> Result<Vec<u8>> {
        self.read_stable(path, admitted, |reader| {
            // The fixed v2 upload grant covers the file's exact length.
            // Probe growth separately so the Vec never grows geometrically.
            let too_large = || Error::Local("Cannot allocate file snapshot".into());
            let length = usize::try_from(reader.limit() - 1).map_err(|_| too_large())?;
            let mut bytes = Vec::new();
            bytes.try_reserve_exact(length).map_err(|_| too_large())?;
            bytes.resize(length, 0);
            read_exact_bytes(reader, &mut bytes, true)?;
            Ok(bytes)
        })
    }

    fn read_stable<T>(
        &self,
        path: &str,
        expected: Option<Stat>,
        read: impl FnOnce(&mut io::Take<&mut fs::File>) -> Result<T>,
    ) -> Result<T> {
        let mut source = self.open_source(path, expected)?;
        // The legacy whole-buffer reader also stops at the growth probe.
        let limit = source.length().saturating_add(1);
        let mut reader = source.file.as_file_mut().take(limit);
        let result = read(&mut reader)?;
        if reader.limit() != 1 {
            return Err(Error::StaleLocal);
        }
        source.check_identity()?;
        Ok(result)
    }
}

fn read_retry(mut reader: impl Read, buffer: &mut [u8]) -> Result<usize> {
    loop {
        match reader.read(buffer) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => return result.map_err(Error::from),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    impl Vault {
        fn hash_current(&self, path: &str) -> Result<String> {
            self.digest(path, None, || Ok(())).map(|(hash, _)| hash)
        }
    }
    #[test]
    fn hashing_checks_the_listing_before_accepting_a_digest() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "file.bin";
        fs::write(dir.path().join(path), b"data").unwrap();
        let listed = vault.file_stat(path).unwrap().unwrap();
        assert_eq!(
            vault.hash(path, listed).unwrap(),
            format!("{:x}", Sha256::digest(b"data"))
        );

        fs::write(dir.path().join(path), b"longer").unwrap();
        assert!(matches!(vault.hash(path, listed), Err(Error::StaleLocal)));
    }

    #[test]
    fn snapshots_recheck_the_admitted_source_before_allocating() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "note.md";
        fs::write(dir.path().join(path), b"base").unwrap();
        let admitted = vault.file_stat(path).unwrap().unwrap();
        assert_eq!(vault.read_snapshot(path, Some(admitted)).unwrap(), b"base");
        for changed in [b"larger".as_slice(), b"x"] {
            fs::write(dir.path().join(path), changed).unwrap();
            assert!(matches!(
                vault.read_snapshot(path, Some(admitted)),
                Err(Error::StaleLocal)
            ));
        }
    }

    #[test]
    fn current_hash_matches_buffered_reads_and_respects_protected_paths() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        for len in [0, 1, 4, 31, 32, 33, 1_048_577] {
            fs::write(dir.path().join("data.bin"), vec![0x5a; len]).unwrap();
            let bytes = vault.read_bytes("data.bin").unwrap();
            assert_eq!(bytes.capacity(), len);
            assert_eq!(
                vault.hash_current("data.bin").unwrap(),
                format!("{:x}", Sha256::digest(bytes))
            );
        }
        fs::create_dir(dir.path().join(".git")).unwrap();
        fs::write(dir.path().join(".git/config"), b"private").unwrap();
        assert!(vault.hash_current(".git/config").is_err());
    }

    #[test]
    fn digest_checks_report_disappeared_and_non_file_paths_as_stale() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::create_dir(dir.path().join("folder")).unwrap();
        for path in ["missing", "folder"] {
            assert!(matches!(vault.hash_current(path), Err(Error::StaleLocal)));
        }
        fs::write(dir.path().join("removed"), b"old").unwrap();
        let result = vault.read_stable("removed", None, |reader| {
            let n = io::copy(reader, &mut Sha256::new())?;
            fs::remove_file(dir.path().join("removed"))?;
            Ok(n)
        });
        assert!(matches!(result, Err(Error::StaleLocal)));
    }

    #[cfg(unix)]
    #[test]
    fn digest_rejects_a_fifo_in_place_of_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let status = std::process::Command::new("mkfifo")
            .arg(dir.path().join("pipe"))
            .status()
            .unwrap();
        assert!(status.success());
        assert!(matches!(vault.hash_current("pipe"), Err(Error::StaleLocal)));
    }

    #[test]
    fn stable_read_rejects_replacement_and_growth_during_hashing() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "data.bin";
        for replace in [false, true] {
            fs::write(dir.path().join(path), b"old").unwrap();
            let result = vault.read_stable(path, None, |reader| {
                if replace {
                    vault
                        .stage_bytes(path, b"new")
                        .unwrap()
                        .install(Publish::Overwrite)
                        .unwrap();
                } else {
                    fs::write(dir.path().join(path), b"longer")?;
                }
                Ok(io::copy(reader, &mut Sha256::new())?)
            });
            assert!(matches!(result, Err(Error::StaleLocal)));
        }
    }

    #[test]
    fn scan_rejects_a_replaced_file_even_when_the_open_file_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "note.md";
        fs::write(dir.path().join(path), b"old").unwrap();
        let listed = vault.file_stat(path).unwrap().unwrap();
        let result = read_chunks(
            &mut vault.source(path, Some(listed)).unwrap(),
            &mut [0; 32],
            |_| {
                vault
                    .stage_bytes(path, b"new")?
                    .install(Publish::Overwrite)?;
                Ok(())
            },
        );
        assert!(matches!(result, Err(Error::StaleLocal)));
        assert_eq!(vault.read_bytes(path).unwrap(), b"new");
    }

    #[test]
    fn empty_windows_cannot_masquerade_as_eof() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::write(dir.path().join("data"), b"a").unwrap();
        let mut source = vault.source("data", None).unwrap();
        assert!(source.read_next(&mut []).is_err());
        let mut buf = [0];
        assert_eq!(source.read_next(&mut buf).unwrap(), 1);
        assert_eq!(&buf, b"a");
        assert_eq!(source.read_next(&mut buf).unwrap(), 0);
    }

    #[test]
    fn a_completed_scan_keeps_the_same_file_for_range_reads_and_commit_checks() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "data";
        let file = dir.path().join(path);
        fs::write(&file, b"abcdef").unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        let listed = vault.file_stat(path).unwrap().unwrap();
        let mut source = vault.source(path, Some(listed)).unwrap();
        assert_eq!(
            read_chunks(&mut source, &mut [0; 2], |_| Ok(())).unwrap(),
            6
        );
        let mut block = [0; 3];
        source.read_range(1, &mut block).unwrap();
        assert_eq!(&block, b"bcd");
        assert_eq!(source.read_next(&mut block).unwrap(), 0);
        source.check_identity().unwrap();

        vault
            .stage_bytes(path, b"ABCDEF")
            .unwrap()
            .install(Publish::Overwrite)
            .unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(file.metadata().unwrap().modified().unwrap(), modified);
        assert!(matches!(source.check_identity(), Err(Error::StaleLocal)));
        assert!(matches!(
            source.read_range(0, &mut block),
            Err(Error::StaleLocal)
        ));
    }

    #[test]
    fn whole_range_checks_eof_even_when_the_reported_length_is_stale() {
        for (actual, reported) in [(b"x".as_slice(), 0), (b"notes", 4), (b"not", 4)] {
            let mut file = io::Cursor::new(actual);
            file.set_position(1);
            let mut buffer = vec![0; reported];
            assert_eq!(
                read_range_at(&mut file, reported as u64, 0, &mut buffer),
                Err(Error::StaleLocal)
            );
            assert_eq!(file.position(), 1);
        }
    }

    #[test]
    fn range_reads_are_exact_bounded_and_preserve_the_forward_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::write(dir.path().join("data"), b"abcdef").unwrap();
        let mut source = vault.source("data", None).unwrap();
        assert_eq!(source.length(), 6);
        let mut buf = [0; 2];
        assert_eq!(source.read_next(&mut buf).unwrap(), 2);
        assert_eq!(&buf, b"ab");
        let mut whole = [0; 6];
        source.read_range(0, &mut whole).unwrap();
        assert_eq!(&whole, b"abcdef");
        source.read_range(4, &mut buf).unwrap();
        assert_eq!(&buf, b"ef");
        source.read_range(0, &mut buf).unwrap();
        assert_eq!(&buf, b"ab");
        source.read_range(6, &mut []).unwrap();
        assert!(source.read_range(7, &mut []).is_err());
        assert!(source.read_range(5, &mut buf).is_err());
        assert!(source.read_range(u64::MAX, &mut buf).is_err());
        assert_eq!(source.read_next(&mut buf).unwrap(), 2);
        assert_eq!(&buf, b"cd");
        source.check_identity().unwrap();
    }

    #[test]
    fn ranges_revalidate_the_open_snapshot_even_after_successful_reads() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "data";
        let file = dir.path().join(path);
        for replace in [false, true] {
            fs::write(&file, b"old").unwrap();
            let listed = vault.file_stat(path).unwrap().unwrap();
            let mut source = vault.source(path, Some(listed)).unwrap();
            source.read_range(0, &mut [0; 1]).unwrap();
            if replace {
                vault
                    .stage_bytes(path, b"new")
                    .unwrap()
                    .install(Publish::Overwrite)
                    .unwrap();
            } else {
                fs::write(&file, b"longer").unwrap();
            }
            assert!(matches!(
                source.read_range(1, &mut [0; 1]),
                Err(Error::StaleLocal)
            ));
            assert!(matches!(
                read_chunks(&mut source, &mut [0; 2], |_| Ok(())),
                Err(Error::StaleLocal)
            ));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_range_cannot_follow_a_replaced_ancestor() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let parent = dir.path().join("folder");
        let moved = dir.path().join("moved");
        fs::create_dir(&parent).unwrap();
        fs::write(parent.join("file"), b"old").unwrap();
        let mut source = vault.source("folder/file", None).unwrap();
        fs::rename(&parent, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &parent).unwrap();
        assert!(source.read_range(0, &mut [0; 3]).is_err());
        assert!(vault.source("folder/file", None).is_err());
    }

    #[test]
    fn short_reads_and_interruptions_do_not_end_the_stream() {
        struct Fragmented(u8);
        impl Read for Fragmented {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.0 += 1;
                match self.0 {
                    1 => Err(io::ErrorKind::Interrupted.into()),
                    2..=4 => {
                        buf[0] = self.0;
                        Ok(1)
                    }
                    _ => Ok(0),
                }
            }
        }
        let mut reader = Fragmented(0);
        let mut buffer = [0; 64];
        for next in [2, 3, 4] {
            assert_eq!(read_retry(&mut reader, &mut buffer).unwrap(), 1);
            assert_eq!(buffer[0], next);
        }
        assert_eq!(read_retry(&mut reader, &mut buffer).unwrap(), 0);
    }

    #[test]
    fn consumer_failure_aborts_before_the_next_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::write(dir.path().join("data"), b"abcdef").unwrap();
        let mut count = 0;
        let result = read_chunks(
            &mut vault.source("data", None).unwrap(),
            &mut [0; 2],
            |bytes| {
                count += 1;
                assert_eq!(bytes, b"ab");
                Err(Error::closed())
            },
        );
        assert!(matches!(result, Err(Error::Connection(_))));
        assert_eq!(count, 1);
    }
}
