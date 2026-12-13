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

pub(super) enum Install<'a, B> {
    Replace(&'a B),
    Create(&'a str),
    Verify(Option<&'a str>),
}

#[allow(async_fn_in_trait)]
pub(super) trait Destination {
    type Error;
    type Bytes;
    async fn replace(&self, expected: &Self::Bytes) -> Result<bool, Self::Error>;
    async fn stage(&self) -> Result<impl StagedWrite<Error = Self::Error>, Self::Error>;
    async fn unchanged(&self, expected: Option<&str>) -> Result<bool, Self::Error>;
    fn check_publish(&self) -> Result<(), Self::Error>;
    async fn cancel(&self) -> Result<(), Self::Error>;
}

/// The intent is durable before entry. A known precondition failure is safe to
/// cancel. A rejected write may be partial and must leave the journal intact.
pub(super) async fn install<I: Destination>(
    io: &I,
    plan: Install<'_, I::Bytes>,
) -> Result<bool, I::Error> {
    let installed = match plan {
        Install::Replace(expected) => io.replace(expected).await?,
        Install::Create(operation) => {
            let staged = io.stage().await?;
            io.check_publish()?;
            staged.publish(Publish::Create(operation)).await?
        }
        Install::Verify(expected) => {
            let staged = io.stage().await?;
            if io.unchanged(expected).await? {
                io.check_publish()?;
                staged.publish(Publish::Overwrite).await?
            } else {
                false
            }
        }
    };
    if !installed {
        io.cancel().await?;
    }
    Ok(installed)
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

    struct File {
        same: bool,
        writable: bool,
        staged: Cell<bool>,
        published: Cell<bool>,
        canceled: Cell<bool>,
    }
    impl Destination for File {
        type Error = ();
        type Bytes = ();
        async fn replace(&self, _: &()) -> Result<bool, ()> {
            Ok(false)
        }
        async fn stage(&self) -> Result<impl StagedWrite<Error = ()>, ()> {
            assert!(!self.staged.replace(true));
            Ok(self)
        }
        async fn unchanged(&self, _: Option<&str>) -> Result<bool, ()> {
            assert!(self.staged.get());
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
    impl StagedWrite for &File {
        type Error = ();
        async fn publish(self, mode: Publish<'_>) -> Result<bool, ()> {
            assert!(!self.published.replace(true));
            match mode {
                Publish::Create("journal") => Ok(true),
                Publish::Create(_) => panic!("unexpected journal ID"),
                Publish::Overwrite => Err(()),
            }
        }
    }
    #[test]
    fn a_stale_attachment_after_staging_keeps_the_journal_without_publishing() {
        for plan in [Install::Verify(Some("hash")), Install::Create("journal")] {
            let file = File {
                same: true,
                writable: false,
                staged: Cell::new(false),
                published: Cell::new(false),
                canceled: Cell::new(false),
            };
            assert_eq!(install(&file, plan).now_or_never(), Some(Err(())));
            assert!(file.staged.get());
            assert!(!file.published.get());
            assert!(!file.canceled.get());
        }
    }
    #[test]
    fn only_cancels_an_intent_when_no_write_started() {
        for (same, precondition, result) in [
            (true, Install::Verify(None), Err(())),
            (false, Install::Verify(None), Ok(false)),
            (true, Install::Replace(&()), Ok(false)),
            (true, Install::Create("journal"), Ok(true)),
        ] {
            let file = File {
                same,
                writable: true,
                staged: Cell::new(false),
                published: Cell::new(false),
                canceled: Cell::new(false),
            };
            assert_eq!(install(&file, precondition).now_or_never(), Some(result));
            assert_eq!(file.canceled.get(), result == Ok(false));
        }
    }
}
