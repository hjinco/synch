//! The JS adapter owns its CryptoKeys. Only short-lived vault key buffers cross this boundary.
use super::*;
use js_sys::Uint8Array;
use wasm_bindgen::prelude::*;

impl From<Error> for JsValue {
    fn from(error: Error) -> Self {
        JsError::new(error.0).into()
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../web-host.internal').VaultCryptoHost")]
    pub type WebHost;
    #[wasm_bindgen(method,catch,js_name=seal)]
    async fn js_seal(
        this: &WebHost,
        key: &Uint8Array,
        iv: Uint8Array,
        aad: Uint8Array,
        plain: &Uint8Array,
    ) -> Result<Uint8Array, JsValue>;
    #[wasm_bindgen(method,catch,js_name=open)]
    async fn js_open(
        this: &WebHost,
        key: &Uint8Array,
        iv: Uint8Array,
        aad: Uint8Array,
        sealed: Uint8Array,
    ) -> Result<Uint8Array, JsValue>;
    #[wasm_bindgen(method,catch,js_name=sha256)]
    async fn js_sha256(this: &WebHost, data: Uint8Array) -> Result<Uint8Array, JsValue>;
}

struct SensitiveArray(Uint8Array);
impl Drop for SensitiveArray {
    fn drop(&mut self) {
        self.0.fill(0, 0, self.0.length());
    }
}
fn array(bytes: &[u8]) -> Uint8Array {
    Uint8Array::from(bytes)
}
fn secret(bytes: Vec<u8>) -> Result<Secret> {
    let owned = Zeroizing::new(bytes);
    Ok(Zeroizing::new(
        owned
            .as_slice()
            .try_into()
            .map_err(|_| Error("Invalid key length"))?,
    ))
}

impl Host for WebHost {
    type Error = JsValue;
    async fn seal(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        plain: &[u8; 32],
    ) -> Result<Vec<u8>, JsValue> {
        let key = SensitiveArray(array(&key[..]));
        let plain = SensitiveArray(array(plain));
        Ok(self
            .js_seal(&key.0, array(iv), array(aad), &plain.0)
            .await?
            .to_vec())
    }
    async fn open(
        &self,
        key: &Secret,
        iv: &[u8; 12],
        aad: &[u8],
        sealed: &[u8; 48],
    ) -> Result<Secret, JsValue> {
        let key = SensitiveArray(array(&key[..]));
        let plain = SensitiveArray(
            self.js_open(&key.0, array(iv), array(aad), array(sealed))
                .await?,
        );
        let mut key = Secret::new([0; 32]);
        if plain.0.length() != key.len() as u32 {
            return Err(Error("Invalid key length").into());
        }
        plain.0.copy_to(&mut key[..]);
        Ok(key)
    }
    async fn sha256(&self, data: &[u8]) -> Result<[u8; 32], JsValue> {
        Ok(self
            .js_sha256(array(data))
            .await?
            .to_vec()
            .try_into()
            .map_err(|_| Error("Invalid SHA-256 digest length"))?)
    }
}

fn parse<T: serde::de::DeserializeOwned>(input: &str) -> Result<T> {
    serde_json::from_str(input).map_err(|_| Error("Invalid vault key metadata or context"))
}
fn serialize(value: &impl serde::Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error("Invalid vault key metadata"))
}

#[wasm_bindgen]
pub fn kdf_metadata(options: &str) -> Result<String, JsValue> {
    Ok(serialize(&Kdf::new(parse(options)?)?)?)
}

#[wasm_bindgen]
pub fn derive_key(password: Vec<u8>, metadata: &str) -> Result<Uint8Array, JsValue> {
    let password = Zeroizing::new(password);
    Ok(array(&parse::<Kdf>(metadata)?.derive(&password)?[..]))
}

#[wasm_bindgen]
pub async fn wrap_key(
    host: WebHost,
    password: Vec<u8>,
    key: Vec<u8>,
    binding: &str,
    options: &str,
) -> Result<String, JsValue> {
    let password = Zeroizing::new(password);
    let key = secret(key)?;
    Ok(serialize(
        &wrap_password(&host, &password, &key, parse(binding)?, parse(options)?).await?,
    )?)
}
#[wasm_bindgen]
pub async fn unwrap_key(
    host: WebHost,
    password: Vec<u8>,
    envelope: &str,
    binding: &str,
) -> Result<Uint8Array, JsValue> {
    let password = Zeroizing::new(password);
    Ok(array(
        &unwrap_password(
            &host,
            &password,
            &parse(envelope)?,
            parse::<Option<Binding>>(binding)?.as_ref(),
        )
        .await?[..],
    ))
}
#[wasm_bindgen(js_name=receiver_public_key)]
pub fn public_key(seed: Vec<u8>) -> Result<Vec<u8>, JsValue> {
    Ok(receiver_public_key(&secret(seed)?))
}
#[wasm_bindgen(js_name=verification_code)]
pub async fn verify(host: WebHost, context: &str, public_key: &[u8]) -> Result<String, JsValue> {
    verification_code(&host, &parse(context)?, public_key).await
}
#[wasm_bindgen(js_name=seal_transfer)]
pub async fn seal(
    host: WebHost,
    key: Vec<u8>,
    public_key: &[u8],
    context: &str,
) -> Result<String, JsValue> {
    let key = secret(key)?;
    Ok(serialize(
        &seal_transfer(&host, &key, public_key, &parse(context)?).await?,
    )?)
}
#[wasm_bindgen(js_name=open_transfer)]
pub async fn open(
    host: WebHost,
    private_key: Vec<u8>,
    context: &str,
    envelope: &str,
) -> Result<Uint8Array, JsValue> {
    Ok(array(
        &open_transfer(
            &host,
            &secret(private_key)?,
            &parse(context)?,
            &parse(envelope)?,
        )
        .await?[..],
    ))
}
