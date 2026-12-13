#![cfg(not(target_arch = "wasm32"))]

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use vault_crypto::*;

#[derive(Deserialize)]
struct Receiver {
    #[serde(rename = "privateKey")]
    private_key: String,
    #[serde(rename = "publicKey")]
    public_key: String,
}
#[derive(Deserialize)]
struct Fixture {
    password: String,
    key: String,
    binding: Binding,
    context: TransferContext,
    receiver: Receiver,
    code: String,
    v1: Envelope,
    v2: Envelope,
    transfer: TransferEnvelope,
}

#[test]
fn native_host_reads_existing_vaults_and_pending_handoffs() {
    let f: Fixture = serde_json::from_str(include_str!(
        "../../../packages/vault-crypto/fixtures/legacy-envelopes.json"
    ))
    .unwrap();
    let seed = Secret::new(
        STANDARD
            .decode(f.receiver.private_key)
            .unwrap()
            .try_into()
            .unwrap(),
    );
    let public = receiver_public_key(&seed);
    assert_eq!(STANDARD.encode(&public), f.receiver.public_key);
    futures_executor::block_on(async {
        let expected = STANDARD.decode(f.key).unwrap();
        for (envelope, binding) in [(&f.v1, None), (&f.v2, Some(&f.binding))] {
            let recovered = unwrap_password(&NativeHost, f.password.as_bytes(), envelope, binding)
                .await
                .unwrap();
            assert_eq!(recovered.as_slice(), expected);
        }
        let recovered = open_transfer(&NativeHost, &seed, &f.context, &f.transfer)
            .await
            .unwrap();
        assert_eq!(recovered.as_slice(), expected);
        assert_eq!(
            verification_code(&NativeHost, &f.context, &public)
                .await
                .unwrap(),
            f.code
        );
    });
}
