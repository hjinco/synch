use super::*;
use futures_util::FutureExt;
use sha2::{Digest, Sha256};
use sync_native::NativeCrypto;
use zeroize::Zeroizing;

pub(crate) struct Remote {
    pub(crate) download_gate: std::rc::Rc<crate::test_support::Gate>,
    cipher: Cipher<Plain>,
    pub(super) blob: Vec<u8>,
}

pub(crate) struct Plain(NativeCrypto);

impl Crypto for Plain {
    type Error = String;
    type Bytes = Vec<u8>;
    type Secret = <NativeCrypto as Crypto>::Secret;
    type Key = <NativeCrypto as Crypto>::Key;
    async fn derive_aes_key(&self, s: &Self::Secret, i: &str) -> Result<Self::Key, String> {
        self.0.derive_aes_key(s, i).await.map_err(|e| e.to_string())
    }
    async fn seal(
        &self,
        k: &Self::Key,
        n: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        a: &[u8],
        h: &[u8],
        p: &Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        self.0.seal(k, n, a, h, p).await.map_err(|e| e.to_string())
    }
    async fn open(
        &self,
        k: &Self::Key,
        n: &[u8; sync_platform::AES_GCM_NONCE_BYTES],
        a: &[u8],
        s: &Vec<u8>,
        start: usize,
    ) -> Result<Vec<u8>, String> {
        self.0
            .open(k, n, a, s, start)
            .await
            .map_err(|e| e.to_string())
    }
    fn random(&self, out: &mut [u8]) -> Result<(), String> {
        self.0.random(out).map_err(|e| e.to_string())
    }
}

impl Fetch for Remote {
    type Error = String;
    type Bytes = Vec<u8>;
    type Crypto = Plain;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<Plain> {
        &self.cipher
    }
    async fn download(&self, _: &str) -> Result<Vec<u8>, String> {
        self.download_gate.wait().await;
        Ok(self.blob.clone())
    }
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        let hash = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Ok((hash, bytes))
    }
}

pub(crate) fn remote(id: &str, body: &[u8]) -> Remote {
    let cipher = Cipher::new(Plain(NativeCrypto), Zeroizing::new(vec![9; 32]));
    let blob = cipher
        .encrypt_blob(&body.to_vec(), id)
        .now_or_never()
        .unwrap()
        .unwrap();
    Remote {
        cipher,
        blob,
        download_gate: Default::default(),
    }
}
