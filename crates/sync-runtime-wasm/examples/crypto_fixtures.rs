//! Test peers use the same envelope implementation and JS primitives as production.
#[path = "../src/crypto_host.rs"]
mod crypto_host;
use crypto_host::{CryptoHost, JsBytes, error};
use js_sys::{Error, Object, Reflect, Uint8Array};
use sync_runtime::{Operation, crypto::Cipher, mutation::Context, mutation::Metadata};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = encryptedBlobSize)]
pub fn encrypted_blob_size(plaintext: f64) -> f64 {
    plaintext + sync_runtime::crypto::encrypted_blob_size(0) as f64
}

#[wasm_bindgen]
pub struct SyncCipher(Cipher<CryptoHost>);

fn object(fields: &[(&str, JsValue)]) -> Result<JsValue, JsValue> {
    let object = Object::new();
    for (name, value) in fields {
        Reflect::set(&object, &(*name).into(), value)?;
    }
    Ok(object.into())
}

fn operation(op: &str) -> Result<Operation, JsValue> {
    match op {
        "upsert" => Ok(Operation::Upsert),
        "delete" => Ok(Operation::Delete),
        _ => Err(Error::new("Invalid sync metadata operation").into()),
    }
}

fn revision(revision: f64) -> Result<u64, JsValue> {
    if revision.fract() == 0.0 && (0.0..=u64::MAX as f64).contains(&revision) {
        Ok(revision as u64)
    } else {
        Err(Error::new("Invalid sync metadata revision").into())
    }
}

#[wasm_bindgen]
impl SyncCipher {
    #[wasm_bindgen(constructor)]
    pub fn new(host: CryptoHost, secret: Uint8Array) -> Self {
        Self(Cipher::new(host, secret.into()))
    }

    #[wasm_bindgen(js_name = encryptMetadata)]
    pub async fn encrypt_metadata(
        &self,
        path: String,
        hash: Option<String>,
        entry_id: &str,
        revision_number: f64,
        op: &str,
        blob_id: Option<String>,
    ) -> Result<String, JsValue> {
        let context = Context {
            entry_id,
            revision: revision(revision_number)?,
            op: operation(op)?,
            blob_id: blob_id.as_deref(),
        };
        self.0
            .encrypt_metadata(&Metadata { path, hash }, &context)
            .await
            .map_err(error)
    }

    #[wasm_bindgen(
        js_name = decryptMetadata,
        unchecked_return_type = "import('../../src/store/entries').SyncedEntryMetadata"
    )]
    pub async fn decrypt_metadata(
        &self,
        envelope: &str,
        entry_id: &str,
        revision_number: f64,
        op: &str,
        blob_id: Option<String>,
    ) -> Result<JsValue, JsValue> {
        let context = Context {
            entry_id,
            revision: revision(revision_number)?,
            op: operation(op)?,
            blob_id: blob_id.as_deref(),
        };
        let metadata = self
            .0
            .decrypt_metadata(envelope, &context)
            .await
            .map_err(error)?;
        object(&[
            ("path", metadata.path.into()),
            ("hash", metadata.hash.map_or(JsValue::NULL, Into::into)),
        ])
    }

    #[wasm_bindgen(js_name = encryptBlob)]
    pub async fn encrypt_blob(
        &self,
        plaintext: Uint8Array,
        blob_id: &str,
    ) -> Result<Uint8Array, JsValue> {
        Ok(self
            .0
            .encrypt_blob(&JsBytes(plaintext), blob_id)
            .await
            .map_err(error)?
            .0)
    }

    #[wasm_bindgen(js_name = decryptBlob)]
    pub async fn decrypt_blob(
        &self,
        envelope: Uint8Array,
        blob_id: &str,
    ) -> Result<Uint8Array, JsValue> {
        Ok(self
            .0
            .decrypt_blob(&JsBytes(envelope), blob_id)
            .await
            .map_err(error)?
            .0)
    }
}

#[path = "../../sync-content/tests/support/v3.rs"]
mod v3;

#[wasm_bindgen]
impl SyncCipher {
    #[wasm_bindgen(js_name = v3Vectors)]
    pub async fn v3_vectors(&self) -> Result<String, JsValue> {
        Ok(v3::exercise(&self.0).await.map_err(error)?.to_string())
    }
}

#[wasm_bindgen(js_name = partitionV3)]
pub fn partition_v3(bytes: &[u8], fragment: usize) -> Result<Vec<u32>, JsValue> {
    use sync_content::v3::partition::Partitioner;
    if fragment == 0 {
        return Err(Error::new("Empty fragment").into());
    }
    let mut lengths = Vec::new();
    let mut worker = Partitioner::default();
    for mut chunk in bytes.chunks(fragment) {
        while !chunk.is_empty() {
            if let Some(cut) = worker.push(&mut chunk)? {
                lengths.push(cut.bytes.len() as u32);
            }
        }
    }
    worker.finish(
        |cut| {
            lengths.push(cut.bytes.len() as u32);
            Ok(())
        },
        JsValue::from_str,
    )?;
    Ok(lengths)
}

#[path = "../src/plan_index.rs"]
mod plan_index;

#[wasm_bindgen(js_name = checkPlanIndex)]
pub async fn check_plan_index(mut index: plan_index::PlanIndex) -> Result<(), JsValue> {
    use sync_content::v3::{
        Block, FileDigest, Id, MIN_BLOCK, PAGE_SIZE,
        plan::{Assignment, Index, Origin},
    };
    let id = |n: u32| {
        format!("00000000-0000-4000-8000-{n:012x}")
            .parse::<Id>()
            .unwrap()
    };
    let make = |n| Block {
        id: id(n),
        length: MIN_BLOCK as u32,
        sha256: FileDigest::of(&n.to_be_bytes()).sha256,
    };
    assert!(index.is_empty().await?);
    let blocks: Vec<_> = (1..=PAGE_SIZE as u32).map(make).collect();
    index.verified(&blocks).await?;
    let block = blocks[17];
    index.verified(&[block, block]).await?;
    assert!(!index.is_empty().await?);
    assert_eq!(
        index.find(block.file()).await?,
        Some(Assignment {
            block,
            origin: Origin::Verified
        })
    );
    let fresh = Assignment {
        block: make(9000),
        origin: Origin::Fresh,
    };
    index.reserve(fresh.block.id, Some(fresh)).await?;
    assert_eq!(index.find(fresh.block.file()).await?, Some(fresh));
    let spare = make(9001);
    assert!(
        index
            .verified(&[
                spare,
                Block {
                    length: 99,
                    ..block
                }
            ])
            .await
            .is_err()
    );
    assert_eq!(index.find(spare.file()).await?, None);
    index.reserve(spare.id, None).await?;
    assert!(index.verified(&[spare]).await.is_err());
    Ok(())
}

#[path = "../../sync-content/tests/support/scan.rs"]
mod scan;

#[path = "../../sync-content/tests/support/pages.rs"]
mod pages;

#[wasm_bindgen(js_name = checkPlanScan)]
pub async fn check_plan_scan(index: plan_index::PlanIndex) -> Result<(), JsValue> {
    pages::exercise().await;
    scan::exercise(index, 65_536).await?;
    Ok(())
}

#[path = "../../sync-content/tests/support/prior.rs"]
mod prior;

#[wasm_bindgen(js_name = checkPriorPlan)]
pub async fn check_prior_plan(index: plan_index::PlanScratch) -> Result<(), JsValue> {
    use sync_content::v3::{
        Id, Page,
        plan::{Host, PlannedPage, Previous, Scan},
    };
    use sync_runtime::application::blocks::manifest::Scratch;

    struct Planner<'a>(&'a plan_index::Spill, usize);
    impl Host for Planner<'_> {
        type Error = JsValue;
        fn fresh_id(&mut self) -> Result<Id, JsValue> {
            self.1 += 1;
            Ok(prior::id(self.1))
        }
        async fn load_page(&mut self, id: Id) -> Result<Page, JsValue> {
            self.0.load(id).await
        }
        async fn stage_page(&mut self, _: PlannedPage) -> Result<(), JsValue> {
            panic!("unexpected new page")
        }
    }
    let scratch = plan_index::Spill::new(index, Default::default());
    let base = prior::base(9, async |id, page| scratch.remember(id, page).await).await?;
    let bytes = prior::edit();
    let scope = prior::scope();
    let mut scan = Scan::new(
        scope,
        scratch.index(),
        Planner(&scratch, 30),
        Some((scope, Previous::Manifest(prior::id(20), &base))),
        bytes.len() as u64,
    )
    .await?;
    for chunk in bytes.chunks(16384) {
        scan.push(chunk).await?;
    }
    prior::check(scan.finish().await?.0, &bytes);
    scratch.close().await
}
