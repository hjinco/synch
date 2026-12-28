//! Authenticate a single v2 envelope in bounded windows. No installation
//! method exists on the private file until the last tag and digest pass.
use super::*;
use blocks::{Network, Platform};
use sha2::{Digest, Sha256};
use sync_content::crypto::BLOB_HEADER_BYTES;
use sync_platform::{AES_GCM_TAG_BYTES, native_crypto::GcmOpener};
use sync_protocol::transport::v3::Whole;
use sync_resources::memory::Stage;
use zeroize::Zeroizing;

const WINDOW: usize = 256 * 1024;

struct Decoder {
    opener: GcmOpener,
    digest: Sha256,
    remaining: u64,
    tag: Vec<u8>,
}

impl Decoder {
    fn start(cipher: &Cipher<Crypto>, object: Whole, first: &[u8]) -> Result<Self> {
        let header = first
            .first_chunk()
            .ok_or_else(|| invalid("Short legacy header"))?;
        let opener = cipher
            .start_blob_open(header, &object.root().to_string())
            .map_err(cipher_error)?;
        Ok(Self {
            opener,
            digest: Sha256::new(),
            remaining: object.length(),
            tag: Vec::with_capacity(AES_GCM_TAG_BYTES),
        })
    }

    fn append(&mut self, bytes: &[u8], output: &mut impl Write) -> Result<u64> {
        let count = self.remaining.min(bytes.len() as u64) as usize;
        let (ciphertext, suffix) = bytes.split_at(count);
        if suffix.len() > AES_GCM_TAG_BYTES - self.tag.len() {
            return Err(invalid("Oversized legacy envelope"));
        }
        self.tag.extend_from_slice(suffix);
        if count != 0 {
            let mut plain = Zeroizing::new(vec![0; count]);
            self.opener
                .update(ciphertext, &mut plain)
                .map_err(|_| invalid("Legacy decryption failed"))?;
            self.digest.update(&*plain);
            output.write_all(&plain)?;
            self.remaining -= count as u64;
        }
        Ok(count as u64)
    }

    fn finish(self, object: Whole) -> Result<FileDigest> {
        let tag = self
            .tag
            .as_slice()
            .try_into()
            .map_err(|_| invalid("Short legacy tag"))?;
        self.opener
            .finish(tag)
            .map_err(|_| invalid("Legacy envelope authentication failed"))?;
        let file = FileDigest {
            length: object.length(),
            sha256: self.digest.finalize().into(),
        };
        if self.remaining != 0 || !object.verifies(file) {
            return Err(invalid("Legacy file verification failed"));
        }
        Ok(file)
    }
}

pub(in crate::session::blocks) async fn read(
    host: &Direct,
    object: Whole,
    path: &str,
    usage: blocks::WholeUse,
    work: &impl blocks::WholeWork<Direct>,
    check: impl Fn() -> Result<()>,
) -> Result<(impl blocks::WholeStage<Direct>, FileDigest)> {
    let hold = work.reservation()?.hold((2 * WINDOW) as u64)?;
    let tasks = host.policy.host.tasks.clone();
    let vault = host.writer().clone();
    let path = path.to_owned();
    let (mut data, mut space) = work
        .run_stage(
            Stage::Disk,
            blocking_read_held(&tasks, hold.clone(), move |check| {
                if vault.excluded(&path)? {
                    return Err(Error::StaleLocal);
                }
                let install = match usage {
                    blocks::WholeUse::History => None,
                    blocks::WholeUse::Install { replacing } => Some((path.as_str(), replacing)),
                };
                space::Space::reserve(&vault, object.length(), install, check).map_err(staging)
            }),
        )
        .await?;
    work.run_stage(Stage::Http, async {
        let mut response = host.http().whole(object, &check).await?;
        let mut decoder = None;
        let mut remaining = object.stored();
        let mut buffer = Vec::with_capacity(WINDOW);
        while let Some(chunk) = response.chunk().await.map_err(crate::access::network)? {
            if chunk.len() as u64 > remaining {
                return Err(invalid("Oversized legacy response"));
            }
            let mut input = chunk.as_ref();
            while !input.is_empty() {
                check()?;
                let n = input.len().min(WINDOW - buffer.len());
                buffer.extend_from_slice(&input[..n]);
                input = &input[n..];
                remaining -= n as u64;
                if buffer.len() != WINDOW && remaining != 0 {
                    continue;
                }
                let (mut state, offset) = match decoder.take() {
                    Some(state) => (state, 0),
                    None => (
                        Decoder::start(host.cipher(), object, &buffer)?,
                        BLOB_HEADER_BYTES,
                    ),
                };
                (decoder, data, space, buffer) = work
                    .during_stream(
                        Stage::ReadAndHash,
                        blocking_read_held(&tasks, hold.clone(), move |check| {
                            check()?;
                            let written = state
                                .append(&buffer[offset..], &mut data)
                                .map_err(staging)?;
                            space.appended(written);
                            buffer.clear();
                            Ok((Some(state), data, space, buffer))
                        }),
                    )
                    .await?;
            }
        }
        check()?;
        if remaining != 0 {
            return Err(invalid("Short legacy response"));
        }
        let expected = work
            .during_stream(Stage::Cpu, async {
                decoder
                    .ok_or_else(|| invalid("Missing legacy response"))?
                    .finish(object)
            })
            .await?;
        let download = Download {
            data,
            space,
            expected,
            index: None,
        };
        Ok((
            Active {
                tasks,
                hold,
                download,
            },
            expected,
        ))
    })
    .await
}

impl blocks::WholeStage<Direct> for Active {
    async fn visit(self, mut consume: impl FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use std::io::Read;
        let mut data = self.download.data;
        let length = self.download.expected.length;
        let mut offset = 0;
        while offset < length {
            let size = (length - offset).min(WINDOW as u64) as usize;
            let (file, bytes) = blocking_read_held(&self.tasks, self.hold.clone(), move |check| {
                check()?;
                if offset == 0 {
                    data.rewind()?;
                }
                let mut bytes = Zeroizing::new(vec![0; size]);
                data.read_exact(&mut bytes)?;
                Ok((data, bytes))
            })
            .await?;
            data = file;
            consume(&bytes)?;
            offset += size as u64;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_tag_authenticates_every_window_before_installation() {
        let cipher = Cipher::new(
            MappedCrypto(|e| Error::Local(e.to_string())),
            Zeroizing::new(vec![5; 32]),
        );
        let root = Id::from_bytes(*uuid::Uuid::new_v4().as_bytes()).unwrap();
        let entry = Id::from_bytes(*uuid::Uuid::new_v4().as_bytes()).unwrap();
        for n in [0, 1, WINDOW - BLOB_HEADER_BYTES - 1, 2 * WINDOW + 9] {
            let data = vec![42; n];
            let file = FileDigest::of(&data);
            let sealed =
                futures_executor::block_on(cipher.encrypt_blob(&data, &root.to_string())).unwrap();
            let object =
                Whole::new(entry, 3, root, sealed.len() as u64, Some(file.sha256)).unwrap();
            let decode = |input: &[u8], query: Whole| -> Result<Vec<u8>> {
                let mut decoder = Decoder::start(&cipher, query, input)?;
                let mut private = Vec::new();
                for bytes in input[BLOB_HEADER_BYTES..].chunks(4093) {
                    decoder.append(bytes, &mut private)?;
                }
                decoder.finish(query)?;
                Ok(private)
            };
            assert_eq!(decode(&sealed, object).unwrap(), data);
            assert!(decode(&sealed[..sealed.len() - 1], object).is_err());
            assert!(
                decode(
                    &sealed,
                    Whole::new(entry, 3, root, object.stored(), Some([1; 32])).unwrap()
                )
                .is_err()
            );
            assert!(
                decode(
                    &sealed,
                    Whole::new(entry, 3, entry, object.stored(), None).unwrap()
                )
                .is_err()
            );
            let mut damaged = sealed;
            *damaged.last_mut().unwrap() ^= 1;
            assert!(decode(&damaged, object).is_err());
        }
    }
}
