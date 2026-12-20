use super::*;

/// JavaScript's `JSON.stringify` for the integral timestamps journals record.
fn number(value: f64) -> String {
    if sync_platform::is_safe_integer(value) {
        format!("{}", value as i64)
    } else {
        serde_json::to_string(&value).unwrap_or_default()
    }
}

impl<H: FileIo> Files<'_, H> {
    /// A recovery copy of `bytes` beside `path`. Retries stage the same write.
    pub(super) async fn copy(
        &self,
        entry_id: &str,
        path: &str,
        timestamp: f64,
        (hash, bytes): (&str, &H::Bytes),
    ) -> Result<Copy<'_, H>, H::Error> {
        let identity = format!(
            "[{},{},{},{}]",
            serde_json::to_string(entry_id).unwrap_or_default(),
            serde_json::to_string(path).unwrap_or_default(),
            number(timestamp),
            serde_json::to_string(hash).unwrap_or_default(),
        );
        let (operation, _) = self
            .host
            .hash(H::Bytes::from_vec(identity.into_bytes()))
            .await?;
        Ok(Copy {
            files: Files {
                host: self.host,
                reservation: self.reservation.clone(),
            },
            entry_id: entry_id.into(),
            path: path.into(),
            timestamp,
            hash: hash.into(),
            bytes: bytes.clone(),
            operation,
        })
    }
}

pub(super) struct Copy<'a, H: FileIo> {
    files: Files<'a, H>,
    entry_id: String,
    path: String,
    timestamp: f64,
    hash: String,
    bytes: H::Bytes,
    pub(super) operation: String,
}

impl<H: FileIo> CopyIo for Copy<'_, H> {
    type Error = H::Error;
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, H::Error> {
        self.files.host.kind(path).await
    }
    async fn folder(&self, path: &str) -> Result<bool, H::Error> {
        self.files.host.folder(path).await
    }
    async fn file_hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.files.read_hash(path).await
    }
    async fn write_copy(&self, path: &str) -> Result<bool, H::Error> {
        self.files
            .host
            .for_write()?
            .write_if_absent(path, &self.bytes, &self.operation)
            .await
    }
    async fn discard_copy(&self) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .discard_staged(&self.operation)
            .await
    }
    fn saved(&self, path: &str) -> Result<(), H::Error> {
        self.files.host.conflict(&Conflict {
            entry_id: &self.entry_id,
            op: Operation::Upsert,
            reason: "local_pending_mutation",
            original_path: &self.path,
            conflict_path: path,
        })
    }
}

impl<H: FileIo> Copy<'_, H> {
    pub(super) async fn save(&self) -> Result<bool, H::Error> {
        let at = self.files.host.local_time(self.timestamp)?;
        save_copy(self, &self.path, at, &self.hash).await
    }
}
