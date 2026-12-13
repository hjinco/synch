//! Stable, sequential reads on a blocking worker. Keep one open file throughout
//! a read and check its identity again before returning any result.
use super::*;
use sha2::{Digest, Sha256};
use std::io::Read;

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

impl Vault {
    pub fn hash(&self, path: &str, expected: Stat) -> Result<String> {
        self.digest(path, Some(expected), || Ok(()))
            .map(|(hash, _)| hash)
    }

    pub(crate) fn digest(
        &self,
        path: &str,
        expected: Option<Stat>,
        check: impl Fn() -> Result<()>,
    ) -> Result<(String, u64)> {
        let mut digest = Sha256::new();
        let mut buffer = [0; 16 * 1024];
        check()?;
        let len = self.read_chunks(path, expected, &mut buffer, |bytes| {
            check()?;
            digest.update(bytes);
            Ok(())
        })?;
        Ok((format!("{:x}", digest.finalize()), len))
    }

    /// The consumer can stop with an error at any boundary. Treat all data
    /// as provisional until this returns successfully, including the last chunk.
    pub(crate) fn read_chunks(
        &self,
        path: &str,
        expected: Option<Stat>,
        buffer: &mut [u8],
        consume: impl FnMut(&[u8]) -> Result<()>,
    ) -> Result<u64> {
        self.read_stable(path, expected, |reader| {
            read_chunks(reader, buffer, consume)
        })
    }

    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.read_stable(path, None, |reader| {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes)?;
            Ok(bytes)
        })
    }

    fn read_stable<T>(
        &self,
        path: &str,
        expected: Option<Stat>,
        read: impl FnOnce(&mut io::Take<&mut fs::File>) -> Result<T>,
    ) -> Result<T> {
        let (mut file, before) = open_regular(self.target(path)?)?;
        if let Some(listed) = expected {
            let current = stat(&before)?;
            if current.mtime != listed.mtime || current.size != listed.size {
                return Err(Error::StaleLocal);
            }
            check_identity(&file, self.target(path)?)?;
        }
        // Leave exactly the growth probe unread when the snapshot still matches.
        let mut reader = file.as_file_mut().take(before.len().saturating_add(1));
        let result = read(&mut reader)?;
        let remaining = reader.limit();
        let after = file.as_file().metadata()?;
        if remaining != 1
            || after.len() != before.len()
            || after.modified()? != before.modified()?
        {
            return Err(Error::StaleLocal);
        }
        check_identity(&file, self.target(path)?)?;
        Ok(result)
    }
}

fn read_chunks(
    mut reader: impl Read,
    buffer: &mut [u8],
    mut consume: impl FnMut(&[u8]) -> Result<()>,
) -> Result<u64> {
    if buffer.is_empty() {
        return Err(Error::Local("Empty read buffer".into()));
    }
    let mut total = 0;
    loop {
        match reader.read(buffer) {
            Ok(0) => return Ok(total),
            Ok(n) => {
                consume(&buffer[..n])?;
                total += n as u64;
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err.into()),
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
    fn current_hash_matches_buffered_reads_and_respects_protected_paths() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        for len in [0, 1, 1_048_577] {
            fs::write(dir.path().join("data.bin"), vec![0x5a; len]).unwrap();
            let bytes = vault.read_bytes("data.bin").unwrap();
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
        let result = vault.read_chunks(path, Some(listed), &mut [0; 32], |_| {
            vault
                .stage_bytes(path, b"new")?
                .install(Publish::Overwrite)?;
            Ok(())
        });
        assert!(matches!(result, Err(Error::StaleLocal)));
        assert_eq!(vault.read_bytes(path).unwrap(), b"new");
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
        let mut observed = Vec::new();
        let len = read_chunks(Fragmented(0), &mut [0; 64], |bytes| {
            observed.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        assert_eq!((observed, len), (vec![2, 3, 4], 3));
        assert!(read_chunks(Fragmented(0), &mut [], |_| unreachable!()).is_err());
    }

    #[test]
    fn consumer_failure_aborts_before_the_next_chunk() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::write(dir.path().join("data"), b"abcdef").unwrap();
        let mut count = 0;
        let result = vault.read_chunks("data", None, &mut [0; 2], |bytes| {
            count += 1;
            assert_eq!(bytes, b"ab");
            Err(Error::closed())
        });
        assert!(matches!(result, Err(Error::Connection(_))));
        assert_eq!(count, 1);
    }
}
