use crate::vault::{Publish, StagedWrite, matching_end};
use sync_platform::Bytes;

/// A write may truncate the destination first or overwrite a prefix in place.
pub fn interrupted(disk: &impl Bytes, source: &impl Bytes, target: &impl Bytes) -> bool {
    let prefix = matching_end(disk, target, 0);
    if prefix == disk.len() {
        return prefix < target.len();
    }
    prefix > 0 && disk.len() == source.len() && matching_end(disk, source, prefix) == disk.len()
}

pub(super) enum Install<'a> {
    Create(&'a str),
    Verify(Option<&'a str>),
}

#[allow(async_fn_in_trait)]
pub(super) trait Destination {
    type Error;
    async fn unchanged(&self, expected: Option<&str>) -> Result<bool, Self::Error>;
    fn check_publish(&self) -> Result<(), Self::Error>;
    async fn cancel(&self) -> Result<(), Self::Error>;

    /// A declined write left the destination untouched. An error could mean
    /// a partial write, so the caller propagates it before reaching this point.
    async fn finish(&self, installed: bool) -> Result<bool, Self::Error> {
        if !installed {
            self.cancel().await?;
        }
        Ok(installed)
    }
}

/// The intent is durable and staging has finished. Consume the prepared
/// write exactly once, rechecking local state after the last staging await.
pub(super) async fn install<I: Destination>(
    io: &I,
    staged: impl StagedWrite<Error = I::Error>,
    plan: Install<'_>,
) -> Result<bool, I::Error> {
    let mode = match plan {
        Install::Create(operation) => Publish::Create(operation),
        Install::Verify(expected) => {
            if !io.unchanged(expected).await? {
                drop(staged);
                return io.finish(false).await;
            }
            Publish::Overwrite
        }
    };
    io.check_publish()?;
    io.finish(staged.publish(mode).await?).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::cell::Cell;
    #[test]
    fn distinguishes_truncation_and_overwritten_prefixes_from_independent_edits() {
        let check = |disk: &[u8]| interrupted(&disk.to_vec(), &b"abcd".to_vec(), &b"wxyz".to_vec());
        assert!(check(b"wx"));
        assert!(check(b"wxcd"));
        assert!(!check(b"wxed"));
        assert!(!check(b"wxyz"));
        assert!(!check(b"abcd"));
        let source = vec![1; 20_000];
        let target = vec![2; 20_000];
        let mut disk = source.clone();
        disk[..9000].fill(2);
        assert!(interrupted(&disk, &source, &target));
        disk[19_999] = 3;
        assert!(!interrupted(&disk, &source, &target));
    }

    #[derive(Default)]
    struct File {
        same: bool,
        checking: crate::test_support::Gate,
        writable: bool,
        discarded: Cell<bool>,
        published: Cell<bool>,
        canceled: Cell<bool>,
    }
    impl Destination for File {
        type Error = ();
        async fn unchanged(&self, _: Option<&str>) -> Result<bool, ()> {
            self.checking.wait().await;
            assert!(!self.discarded.get());
            Ok(self.same)
        }
        fn check_publish(&self) -> Result<(), ()> {
            self.writable.then_some(()).ok_or(())
        }
        async fn cancel(&self) -> Result<(), ()> {
            self.canceled.set(true);
            Ok(())
        }
    }
    // This prepared file holds no plaintext buffer. Dropping it without
    // publication discards only this attempt's private temporary file.
    struct Ready<'a>(&'a File);
    impl Drop for Ready<'_> {
        fn drop(&mut self) {
            if !self.0.published.get() {
                assert!(!self.0.discarded.replace(true));
            }
        }
    }
    impl StagedWrite for Ready<'_> {
        type Error = ();
        async fn publish(self, mode: Publish<'_>) -> Result<bool, ()> {
            assert!(!self.0.published.replace(true));
            match mode {
                Publish::Create("journal") => Ok(true),
                Publish::Create("collision") => Ok(false),
                Publish::Create(_) => panic!("unexpected journal ID"),
                Publish::Overwrite => Err(()),
            }
        }
    }

    #[test]
    fn cancellation_during_the_last_local_check_drops_the_stage_and_keeps_the_intent() {
        let file = File {
            same: true,
            writable: true,
            ..File::default()
        };
        file.checking.close();
        let result = install(&file, Ready(&file), Install::Verify(Some("base"))).now_or_never();
        assert!(result.is_none());
        assert!(file.discarded.get());
        assert!(!file.published.get());
        assert!(!file.canceled.get());
    }

    #[test]
    fn a_stale_attachment_after_staging_keeps_the_journal_without_publishing() {
        for plan in [Install::Verify(Some("hash")), Install::Create("journal")] {
            let file = File {
                same: true,
                writable: false,
                ..File::default()
            };
            assert_eq!(
                install(&file, Ready(&file), plan).now_or_never(),
                Some(Err(()))
            );
            assert!(file.discarded.get());
            assert!(!file.published.get());
            assert!(!file.canceled.get());
        }
    }
    #[test]
    fn only_cancels_an_intent_when_no_write_started() {
        for (same, precondition, result) in [
            (true, Install::Verify(None), Err(())),
            (false, Install::Verify(None), Ok(false)),
            (false, Install::Verify(Some("changed")), Ok(false)),
            (true, Install::Create("journal"), Ok(true)),
            (true, Install::Create("collision"), Ok(false)),
        ] {
            let file = File {
                same,
                writable: true,
                ..File::default()
            };
            assert_eq!(
                install(&file, Ready(&file), precondition).now_or_never(),
                Some(result)
            );
            assert_eq!(file.canceled.get(), result == Ok(false));
            assert_eq!(file.discarded.get(), !same);
        }
    }
}
