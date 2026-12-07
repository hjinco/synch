use serde::Deserialize;

/// Journal payloads can exceed the WASM heap. Compare bounded windows of the
/// host buffers without retaining another copy of any file.
pub trait Bytes {
    fn size(&self) -> usize;
    fn read(&self, offset: usize, dest: &mut [u8]);
}

fn common_end(a: &impl Bytes, b: &impl Bytes, mut offset: usize) -> usize {
    let end = a.size().min(b.size());
    let (mut left, mut right) = ([0; 8192], [0; 8192]);
    while offset < end {
        let count = (end - offset).min(left.len());
        a.read(offset, &mut left[..count]);
        b.read(offset, &mut right[..count]);
        if let Some(i) = left[..count].iter().zip(&right).position(|(x, y)| x != y) {
            return offset + i;
        }
        offset += count;
    }
    offset
}

/// A write may truncate the destination first or overwrite a prefix in place.
pub fn interrupted(disk: &impl Bytes, source: &impl Bytes, target: &impl Bytes) -> bool {
    let prefix = common_end(disk, target, 0);
    if prefix == disk.size() {
        return prefix < target.size();
    }
    prefix > 0 && disk.size() == source.size() && common_end(disk, source, prefix) == disk.size()
}

#[derive(Deserialize)]
pub struct Install {
    pub expected: Option<String>,
    pub compare: bool,
    pub create: bool,
}

#[allow(async_fn_in_trait)]
pub trait Destination {
    type Error;
    async fn replace(&self) -> Result<bool, Self::Error>;
    async fn create(&self) -> Result<bool, Self::Error>;
    async fn unchanged(&self, expected: Option<&str>) -> Result<bool, Self::Error>;
    async fn write(&self) -> Result<(), Self::Error>;
    async fn cancel(&self) -> Result<(), Self::Error>;
}

/// The intent is durable before entry. A known precondition failure is safe to
/// cancel. A rejected write may be partial and must leave the journal intact.
pub async fn install<I: Destination>(io: &I, plan: Install) -> Result<bool, I::Error> {
    let installed = if plan.compare {
        io.replace().await?
    } else if plan.expected.is_none() && plan.create {
        io.create().await?
    } else if io.unchanged(plan.expected.as_deref()).await? {
        io.write().await?;
        true
    } else {
        false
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
    impl Bytes for &[u8] {
        fn size(&self) -> usize {
            self.len()
        }
        fn read(&self, offset: usize, dest: &mut [u8]) {
            dest.copy_from_slice(&self[offset..offset + dest.len()]);
        }
    }
    #[test]
    fn distinguishes_truncation_and_overwritten_prefixes_from_independent_edits() {
        let check = |disk: &[u8]| interrupted(&disk, &b"abcd".as_slice(), &b"wxyz".as_slice());
        assert!(check(b"wx"));
        assert!(check(b"wxcd"));
        assert!(!check(b"wxed"));
        assert!(!check(b"wxyz"));
        assert!(!check(b"abcd"));
        let source = vec![1; 20_000];
        let target = vec![2; 20_000];
        let mut disk = source.clone();
        disk[..9000].fill(2);
        assert!(interrupted(
            &disk.as_slice(),
            &source.as_slice(),
            &target.as_slice()
        ));
        disk[19_999] = 3;
        assert!(!interrupted(
            &disk.as_slice(),
            &source.as_slice(),
            &target.as_slice()
        ));
    }

    struct File {
        same: bool,
        canceled: Cell<bool>,
    }
    impl Destination for File {
        type Error = ();
        async fn replace(&self) -> Result<bool, ()> {
            Ok(false)
        }
        async fn create(&self) -> Result<bool, ()> {
            Ok(true)
        }
        async fn unchanged(&self, _: Option<&str>) -> Result<bool, ()> {
            Ok(self.same)
        }
        async fn write(&self) -> Result<(), ()> {
            Err(())
        }
        async fn cancel(&self) -> Result<(), ()> {
            self.canceled.set(true);
            Ok(())
        }
    }
    #[test]
    fn only_cancels_an_intent_when_no_write_started() {
        for (same, compare, create, result) in [
            (true, false, false, Err(())),
            (false, false, false, Ok(false)),
            (true, true, true, Ok(false)),
            (true, false, true, Ok(true)),
        ] {
            let file = File {
                same,
                canceled: Cell::new(false),
            };
            assert_eq!(
                install(
                    &file,
                    Install {
                        expected: None,
                        compare,
                        create
                    }
                )
                .now_or_never(),
                Some(result)
            );
            assert_eq!(file.canceled.get(), result == Ok(false));
        }
    }
}
