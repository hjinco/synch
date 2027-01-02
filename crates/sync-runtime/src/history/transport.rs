//! Keep host values in their native codec. A malformed acknowledgement may
//! follow a committed write, while a rejected request must propagate unchanged.
use super::*;
use serde::de::DeserializeOwned;

#[allow(async_fn_in_trait)]
pub trait Transport: Errors {
    async fn restore_v3(
        &self,
        _path: &str,
        _entry: &Entry,
        _version: &Version,
    ) -> Result<(), Self::Error> {
        Err(Self::invalid("V3 restore is unavailable on this transport"))
    }
    async fn restore_deleted_v3(&self, _entries: Vec<Entry>) -> Result<Restored, Self::Error> {
        Err(Self::invalid(
            "V3 deleted file restore is unavailable on this transport",
        ))
    }
    type Value;
    fn protocol(&self) -> Result<sync_protocol::realtime::SyncProtocol, Self::Error>;
    async fn request(
        &self,
        kind: Request,
        payload: &(impl Serialize + ?Sized),
    ) -> Result<Self::Value, Self::Error>;
    fn decode<T: DeserializeOwned>(value: Self::Value) -> Result<T, Self::Error>;
}

#[derive(Deserialize)]
struct Batch<T> {
    results: Vec<T>,
}

impl<E> History<E> {
    pub(super) async fn request<I: Transport<Error = E>, T>(
        &self,
        io: &I,
        kind: Request,
        payload: &(impl Serialize + ?Sized),
        decode: impl FnOnce(I::Value) -> Result<T, E>,
    ) -> Result<T, E> {
        let value = self.during(io.request(kind, payload)).await?;
        let result = decode(value)?;
        // A host decoder may reenter the runtime while reading reply fields.
        self.check()?;
        Ok(result)
    }

    pub(super) async fn batch<I: Transport<Error = E>, T: DeserializeOwned>(
        &self,
        io: &I,
        kind: Request,
        payload: &(impl Serialize + ?Sized),
    ) -> Result<Option<Vec<T>>, E> {
        self.request(io, kind, payload, |value| {
            Ok(I::decode::<Batch<T>>(value).ok().map(|b| b.results))
        })
        .await
    }
}
