//! Response rules for a single v2 blob PUT.
use super::{Outcome, UploadFailure};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Uploaded {
    Ready,
    Quota,
    TooLarge,
}

/// Only a server response can confirm a duplicate or reject a file. Host
/// errors retain their identity even when they carry an HTTP status.
pub fn classify_upload<E>(
    size: usize,
    response: Result<(), UploadFailure<E>>,
) -> Result<Outcome<Uploaded, E>, E> {
    match response {
        Ok(()) => Ok(Outcome::Transferred(Uploaded::Ready, size)),
        Err(UploadFailure::Host(error)) => Err(error),
        Err(UploadFailure::Rejected {
            error,
            status,
            code,
        }) => match (status, code.as_str()) {
            // The blob already exists. No new bytes count toward throughput.
            (409, _) => Ok(Outcome::Transferred(Uploaded::Ready, 0)),
            (413, "quota_exceeded") => Ok(Outcome::Rejected(Uploaded::Quota, error)),
            (413, _) => Ok(Outcome::Rejected(Uploaded::TooLarge, error)),
            _ => Err(error),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rejection(status: u16, code: &str) -> Result<Outcome<Uploaded, &'static str>, &'static str> {
        classify_upload(
            123,
            Err(UploadFailure::Rejected {
                error: "server",
                status,
                code: code.into(),
            }),
        )
    }

    #[test]
    fn only_a_new_blob_counts_toward_throughput() {
        assert_eq!(
            classify_upload::<()>(123, Ok(())),
            Ok(Outcome::Transferred(Uploaded::Ready, 123))
        );
        for code in ["exists", ""] {
            assert_eq!(
                rejection(409, code),
                Ok(Outcome::Transferred(Uploaded::Ready, 0))
            );
        }
    }

    #[test]
    fn quota_and_size_are_distinct_rejections_only_for_413() {
        assert_eq!(
            rejection(413, "quota_exceeded"),
            Ok(Outcome::Rejected(Uploaded::Quota, "server"))
        );
        for code in ["", "file_too_large", "unknown"] {
            assert_eq!(
                rejection(413, code),
                Ok(Outcome::Rejected(Uploaded::TooLarge, "server"))
            );
        }
        for status in [401, 429, 503] {
            assert_eq!(rejection(status, "quota_exceeded"), Err("server"));
        }
        assert_eq!(
            classify_upload(123, Err(UploadFailure::Host(409))),
            Err(409)
        );
    }
}
