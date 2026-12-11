//! Vault key formats and algorithms shared by the Web Crypto and native hosts.
mod password;
mod transfer;
pub use password::*;
pub use transfer::*;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
pub use native::NativeHost;
#[cfg(target_arch = "wasm32")]
mod wasm;

use zeroize::Zeroizing;

pub type Secret = Zeroizing<[u8; 32]>;

#[derive(Debug)]
pub struct Error(&'static str);
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Error {}
type Result<T, E = Error> = core::result::Result<T, E>;

/// One-shot primitives for 32-byte vault keys. Host errors retain their original type.
#[allow(async_fn_in_trait)]
pub trait Host {
    type Error: From<Error>;
    async fn seal(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        plain: &[u8; 32],
    ) -> Result<Vec<u8>, Self::Error>;
    async fn open(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        sealed: &[u8; 48],
    ) -> Result<Secret, Self::Error>;
    async fn sha256(&self, data: &[u8]) -> Result<[u8; 32], Self::Error>;
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| Error("Secure randomness is unavailable"))?;
    Ok(bytes)
}

fn json(value: &impl serde::Serialize) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|_| Error("Invalid vault key context"))
}
