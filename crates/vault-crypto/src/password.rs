use super::*;
use argon2::{Algorithm, Argon2, Block, Params, Version};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub vault_id: String,
    pub user_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Kdf {
    pub name: String,
    #[serde(rename = "memoryKiB")]
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    pub salt: String,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct KdfOptions {
    #[serde(rename = "memoryKiB")]
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
}

// The server's v1/v2 profile sets the maximum memory and passes per unlock.
const MAX_MEMORY_KIB: u32 = 65_536;
const MAX_ITERATIONS: u32 = 3;

fn bounded_params(memory: u32, iterations: u32, lanes: u32) -> Result<Params> {
    if memory > MAX_MEMORY_KIB || iterations > MAX_ITERATIONS {
        return Err(Error("Argon2id cost exceeds the vault unlock limit"));
    }
    // Argon2 requires at least eight blocks per lane, bounding lanes by memory.
    if lanes > memory / 8 {
        return Err(Error("Invalid Argon2id parameters"));
    }
    Params::new(memory, iterations, lanes, Some(32))
        .map_err(|_| Error("Invalid Argon2id parameters"))
}

impl Default for KdfOptions {
    fn default() -> Self {
        Self {
            memory_kib: MAX_MEMORY_KIB,
            iterations: MAX_ITERATIONS,
            parallelism: 1,
        }
    }
}

impl Kdf {
    pub fn new(options: KdfOptions) -> Result<Self> {
        bounded_params(options.memory_kib, options.iterations, options.parallelism)?;
        Ok(Self {
            name: "argon2id".into(),
            memory_kib: options.memory_kib,
            iterations: options.iterations,
            parallelism: options.parallelism,
            salt: STANDARD.encode(random::<16>()?),
        })
    }

    pub fn derive(&self, password: &[u8]) -> Result<Secret> {
        if self.name != "argon2id" {
            return Err(Error("Unsupported vault KDF"));
        }
        if password.is_empty() {
            return Err(Error("Password is required"));
        }
        let params = bounded_params(self.memory_kib, self.iterations, self.parallelism)?;
        let salt = decode(&self.salt)?;
        let mut blocks = Zeroizing::new(Vec::new());
        blocks
            .try_reserve_exact(params.block_count())
            .map_err(|_| Error("Cannot allocate Argon2id memory"))?;
        blocks.resize(params.block_count(), Block::default());
        let mut key = Zeroizing::new([0; 32]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into_with_memory(password, &salt, &mut key[..], blocks.as_mut_slice())
            .map_err(|_| Error("Invalid Argon2id inputs"))?;
        Ok(key)
    }
}

// Match the forgiving base64 accepted by atob for existing password wrappers.
fn decode(s: &str) -> Result<Vec<u8>> {
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    let alphabet = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    alphabet
        .decode(
            s.bytes()
                .filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c))
                .collect::<Vec<_>>(),
        )
        .map_err(|_| Error("Invalid base64 in password wrapper"))
}

#[derive(Deserialize, Serialize)]
pub struct KeyWrap {
    pub algorithm: String,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub version: u32,
    pub key_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<Binding>,
    pub kdf: Kdf,
    pub wrap: KeyWrap,
}

// JS password prompts use String.trim(). Match its whitespace set for native callers.
fn wrapper_password(password: &[u8]) -> Result<()> {
    let value = std::str::from_utf8(password).map_err(|_| Error("Invalid password encoding"))?;
    if value.is_empty() {
        return Err(Error("Password is required"));
    }
    let whitespace = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    if value.starts_with(whitespace) || value.ends_with(whitespace) {
        return Err(Error("Password cannot start or end with spaces"));
    }
    Ok(())
}

fn aad(binding: Option<&Binding>) -> Result<Vec<u8>> {
    match binding {
        None => Ok(vec![]),
        Some(b) if !b.vault_id.is_empty() && !b.user_id.is_empty() => {
            json(&("synch.password-wrapper", 2, &b.vault_id, &b.user_id, 1))
        }
        _ => Err(Error("Invalid password wrapper binding")),
    }
}

pub async fn wrap_password<H: Host>(
    host: &H,
    password: &[u8],
    plain: &[u8; 32],
    binding: Option<Binding>,
    options: KdfOptions,
) -> Result<Envelope, H::Error> {
    wrapper_password(password)?;
    let aad = aad(binding.as_ref())?;
    let kdf = Kdf::new(options)?;
    let key = kdf.derive(password)?;
    let iv = random()?;
    let sealed = host.seal(&key, &iv, &aad, plain).await?;
    Ok(Envelope {
        version: if binding.is_some() { 2 } else { 1 },
        key_version: 1,
        binding,
        kdf,
        wrap: KeyWrap {
            algorithm: "aes-256-gcm".into(),
            nonce: STANDARD.encode(iv),
            ciphertext: STANDARD.encode(sealed),
        },
    })
}

pub async fn unwrap_password<H: Host>(
    host: &H,
    password: &[u8],
    envelope: &Envelope,
    expected: Option<&Binding>,
) -> Result<Secret, H::Error> {
    wrapper_password(password)?;
    if envelope.key_version != 1 || envelope.wrap.algorithm != "aes-256-gcm" {
        return Err(Error("Unsupported password wrapper").into());
    }
    match (envelope.version, envelope.binding.as_ref()) {
        (1, None) => (),
        (2, Some(b)) if Some(b) == expected => (),
        (2, Some(_)) => {
            return Err(
                Error("Vault password wrapper belongs to a different vault or user").into(),
            );
        }
        _ => return Err(Error("Invalid password wrapper version or binding").into()),
    }
    let aad = aad(envelope.binding.as_ref())?;
    let iv = decode(&envelope.wrap.nonce)?
        .try_into()
        .map_err(|_| Error("Invalid vault key nonce"))?;
    let sealed = decode(&envelope.wrap.ciphertext)?
        .try_into()
        .map_err(|_| Error("Invalid sealed vault key length"))?;
    let key = envelope.kdf.derive(password)?;
    host.open(&key, &iv, &aad, &sealed).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extreme_lane_counts_return_an_error() {
        assert!(bounded_params(MAX_MEMORY_KIB, 1, u32::MAX).is_err());
    }
}
