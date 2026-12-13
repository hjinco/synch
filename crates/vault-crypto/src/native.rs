use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use sha2::{Digest, Sha256};

pub struct NativeHost;

impl Host for NativeHost {
    type Error = Error;
    async fn seal(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        plain: &[u8; 32],
    ) -> Result<Vec<u8>> {
        Aes256Gcm::new((&**key).into())
            .encrypt(iv.into(), Payload { msg: plain, aad })
            .map_err(|_| Error("Vault key encryption failed"))
    }
    async fn open(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        sealed: &[u8; 48],
    ) -> Result<Secret> {
        let bytes = Zeroizing::new(
            Aes256Gcm::new((&**key).into())
                .decrypt(iv.into(), Payload { msg: sealed, aad })
                .map_err(|_| Error("Vault key authentication failed"))?,
        );
        Ok(Zeroizing::new(
            bytes
                .as_slice()
                .try_into()
                .map_err(|_| Error("Invalid vault key length"))?,
        ))
    }
    async fn sha256(&self, data: &[u8]) -> Result<[u8; 32]> {
        Ok(Sha256::digest(data).into())
    }
}
