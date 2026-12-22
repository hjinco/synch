use super::ApiVersion;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deployment {
    Managed,
    SelfHosted,
    Unknown,
}

impl Deployment {
    /// Hosts supply the parsed hostname of the URL used to open this socket.
    pub fn from_hostname(hostname: Option<&str>) -> Self {
        let Some(host) = hostname.filter(|name| !name.is_empty()) else {
            return Self::Unknown;
        };
        const MANAGED: &str = "api.synch.run";
        let host = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
        if host
            .strip_suffix(MANAGED)
            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
        {
            Self::Managed
        } else {
            Self::SelfHosted
        }
    }
}

/// Advertised limits for a supported direct-block wire format. Restrict
/// larger future announcements to the bounds this implementation knows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockBatch {
    pub max_items: usize,
    pub max_item_cipher_bytes: usize,
}

impl BlockBatch {
    pub const MAX_ITEMS: usize = 256;
    pub const MAX_ITEM_CIPHER_BYTES: usize = 128 * 1024;

    fn parse(value: &Value, version: u64) -> Option<Self> {
        let count = value["maxItems"].as_u64()?;
        let bytes = value["maxItemCipherBytes"].as_u64()?;
        if value["version"].as_u64()? != version
            || !(2..=sync_platform::MAX_SAFE_INTEGER).contains(&count)
            || !(sync_content::v3::OVERHEAD as u64..=sync_platform::MAX_SAFE_INTEGER)
                .contains(&bytes)
        {
            return None;
        }
        Some(Self {
            max_items: count.min(Self::MAX_ITEMS as u64) as usize,
            max_item_cipher_bytes: bytes.min(Self::MAX_ITEM_CIPHER_BYTES as u64) as usize,
        })
    }
}

/// Fixed at hello. Storage quota remains live through policy_updated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capabilities {
    pub deployment: Deployment,
    /// Selection checks field presence on the original hello separately.
    pub api_version: Option<ApiVersion>,
    pub presence: bool,
    pub block_put_batch: Option<BlockBatch>,
    pub block_get_batch: Option<BlockBatch>,
}

impl Capabilities {
    pub(super) fn from_hello(deployment: Deployment, hello: &Value) -> Self {
        Self {
            deployment,
            api_version: hello["apiVersion"].as_str().and_then(ApiVersion::parse),
            presence: hello["presenceSupported"] == true,
            block_put_batch: BlockBatch::parse(&hello["blockPutBatch"], 2),
            block_get_batch: BlockBatch::parse(&hello["blockGetBatch"], 1),
        }
    }
}

#[test]
fn deployment_uses_the_same_domain_boundary_as_plugin_settings() {
    for host in [
        "api.synch.run",
        "Preview.API.SYNCH.RUN",
        "api.synch.run.",
        "a.b.api.synch.run",
    ] {
        assert_eq!(Deployment::from_hostname(Some(host)), Deployment::Managed);
    }
    for host in [
        "localhost",
        "[::1]",
        "synch.run",
        "notapi.synch.run",
        "api.synch.run.example",
    ] {
        assert_eq!(
            Deployment::from_hostname(Some(host)),
            Deployment::SelfHosted
        );
    }
    for host in [None, Some("")] {
        assert_eq!(Deployment::from_hostname(host), Deployment::Unknown);
    }
}

#[test]
fn batch_directions_are_negotiated_independently_and_only_for_known_versions() {
    use serde_json::json;
    let put = json!({"version":2,"maxItems":512,"maxItemCipherBytes":262144});
    let get = json!({"version":1,"maxItems":2,"maxItemCipherBytes":32});
    let hello = |upload: Value, download: Value| {
        Capabilities::from_hello(
            Deployment::SelfHosted,
            &json!({"blockPutBatch":upload,"blockGetBatch":download}),
        )
    };
    let both = hello(put.clone(), get.clone());
    assert_eq!(
        both.block_put_batch,
        Some(BlockBatch {
            max_items: 256,
            max_item_cipher_bytes: 131072
        })
    );
    assert_eq!(
        both.block_get_batch,
        Some(BlockBatch {
            max_items: 2,
            max_item_cipher_bytes: 32
        })
    );
    for bad in [
        Value::Null,
        json!(true),
        json!({}),
        json!({"version":3,"maxItems":2,"maxItemCipherBytes":32}),
        json!({"version":1,"maxItems":1,"maxItemCipherBytes":32}),
        json!({"version":1,"maxItems":2,"maxItemCipherBytes":31}),
        json!({"version":1,"maxItems":2.5,"maxItemCipherBytes":32}),
        json!({"version":1,"maxItems":2,"maxItemCipherBytes":9007199254740992u64}),
    ] {
        let single = hello(put.clone(), bad);
        assert_eq!(single.block_put_batch, both.block_put_batch);
        assert_eq!(single.block_get_batch, None);
    }
    assert_eq!(hello(get.clone(), get.clone()).block_put_batch, None);
    assert_eq!(hello(put.clone(), put).block_get_batch, None);
    let old = Capabilities::from_hello(Deployment::Unknown, &json!({}));
    assert!(old.block_put_batch.is_none() && old.block_get_batch.is_none());
}
