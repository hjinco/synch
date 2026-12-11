use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

const VERSION: u8 = 2;
const ALGORITHM: &str = "x-wing-aes-256-gcm";
const PAYLOAD_BYTES: usize = x_wing::CIPHERTEXT_SIZE + 12 + 48;

#[derive(Serialize, Deserialize)]
pub struct TransferEnvelope {
    pub version: u8,
    pub algorithm: String,
    pub ciphertext: String,
}

use x_wing::{Decapsulator, KeyExport, TryDecapsulate};
use zeroize::Zeroize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferContext {
    pub request_id: String,
    pub vault_id: String,
    pub user_id: String,
    pub access_version: u64,
}
impl TransferContext {
    fn label(&self) -> Result<Vec<u8>> {
        if self.request_id.is_empty()
            || self.vault_id.is_empty()
            || self.user_id.is_empty()
            || !(1..=(1 << 53) - 1).contains(&self.access_version)
        {
            return Err(Error("Invalid transfer context"));
        }
        json(&(
            "synch.vault-key-transfer",
            VERSION,
            ALGORITHM,
            &self.request_id,
            &self.vault_id,
            &self.user_id,
            self.access_version,
        ))
    }
}

pub fn receiver_public_key(seed: &Secret) -> Vec<u8> {
    x_wing::DecapsulationKey::from(**seed)
        .encapsulation_key()
        .to_bytes()
        .to_vec()
}

pub async fn verification_code<H: Host>(
    host: &H,
    context: &TransferContext,
    public_key: &[u8],
) -> Result<String, H::Error> {
    if public_key.len() != x_wing::ENCAPSULATION_KEY_SIZE {
        return Err(Error("Invalid receiver key").into());
    }
    let hash = host
        .sha256(&[context.label()?.as_slice(), public_key].concat())
        .await?;
    Ok(hash[..16]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| format!("{:02x}{:02x}", pair[0], pair[1]))
        .collect::<Vec<_>>()
        .join("-"))
}

pub async fn seal_transfer<H: Host>(
    host: &H,
    key: &[u8; 32],
    public_key: &[u8],
    context: &TransferContext,
) -> Result<TransferEnvelope, H::Error> {
    let binding = context.label()?;
    let receiver = x_wing::EncapsulationKey::try_from(public_key)
        .map_err(|_| Error("Invalid receiver key"))?;
    let mut randomness = Zeroizing::new([0u8; 64]);
    getrandom::fill(&mut randomness[..])
        .map_err(|_| Error("Unable to obtain transfer randomness"))?;
    // Match the existing X25519 sender's rejection of non-contributory peers.
    let peer = x25519_dalek::PublicKey::from(<[u8; 32]>::try_from(&public_key[1184..]).unwrap());
    let ephemeral =
        x25519_dalek::StaticSecret::from(<[u8; 32]>::try_from(&randomness[32..]).unwrap());
    if !ephemeral.diffie_hellman(&peer).was_contributory() {
        return Err(Error("Invalid receiver key").into());
    }
    let (ct, mut shared) = receiver.encapsulate_deterministic((&*randomness).into());
    let wrapping = Zeroizing::new(shared.0);
    shared.zeroize();
    let iv = random()?;
    let aad = [binding.as_slice(), ct.as_slice()].concat();
    let sealed = host.seal(&wrapping, &iv, &aad, key).await?;
    Ok(TransferEnvelope {
        version: VERSION,
        algorithm: ALGORITHM.into(),
        ciphertext: STANDARD.encode([ct.as_slice(), &iv, &sealed].concat()),
    })
}
pub async fn open_transfer<H: Host>(
    host: &H,
    private: &Secret,
    context: &TransferContext,
    envelope: &TransferEnvelope,
) -> Result<Secret, H::Error> {
    let label = context.label()?;
    if envelope.version != VERSION
        || envelope.algorithm != ALGORITHM
        || envelope.ciphertext.len() != PAYLOAD_BYTES.div_ceil(3) * 4
    {
        return Err(Error("Invalid key transfer envelope").into());
    }
    let payload = STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| Error("Invalid key transfer ciphertext"))?;
    if payload.len() != PAYLOAD_BYTES {
        return Err(Error("Invalid transfer length").into());
    }
    let (ct, rest) = payload.split_at(x_wing::CIPHERTEXT_SIZE);
    let (iv, sealed) = rest.split_at(12);
    let receiver = x_wing::DecapsulationKeyRejectNonContrib::from(**private);
    let mut shared = receiver
        .try_decapsulate(ct.try_into().unwrap())
        .map_err(|_| Error("Invalid key transfer"))?;
    let wrapping = Zeroizing::new(shared.0);
    shared.zeroize();
    host.open(
        &wrapping,
        iv.try_into().unwrap(),
        &[label.as_slice(), ct].concat(),
        sealed.try_into().unwrap(),
    )
    .await
}
