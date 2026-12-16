#[path = "../../sync-content/tests/support/scan.rs"]
mod scan;

use futures_executor::block_on;
use sha2::{Digest, Sha256};
use sync_content::{
    ContentRef, Operation,
    crypto::Cipher,
    v3::{EncryptedRevision, KeyVersion, MAX_BLOCK, Members, Metadata, Revision},
};
use sync_native::{NativeCrypto, store::PlanIndex};
use zeroize::Zeroizing;

#[test]
fn sqlite_plan_authenticates_the_revision_and_reconstructs_each_occurrence() {
    block_on(async {
        let (scope, root, manifest) = scan::exercise(PlanIndex::open().unwrap(), 17011)
            .await
            .unwrap();
        let keys = Cipher::new(NativeCrypto, Zeroizing::new(vec![5; 32]));
        let content = keys.v3(scope.vault, scope.key_version);
        let metadata = keys.v3(scope.vault, KeyVersion::new(9).unwrap());
        let revision = Revision {
            entry_id: scope.entry,
            revision: 2,
            op: Operation::Upsert,
            content_ref: Some(ContentRef::Manifest(root)),
        };
        let fields = Metadata {
            path: "첨부.bin".into(),
            content_key_version: Some(scope.key_version),
            length: Some(manifest.file().length),
            sha256: Some(manifest.file().sha256),
        };
        let wire = metadata.seal_revision(revision, &fields).await.unwrap();
        let sealed = content.seal_manifest(root, &manifest).await.unwrap();
        let envelope = EncryptedRevision::parse(&wire).unwrap();
        let opened = metadata.open_revision(revision, &envelope).await.unwrap();
        let manifest = content
            .open_manifest(root, opened.file().unwrap(), &sealed)
            .await
            .unwrap();
        let manifest = manifest.manifest();
        let Members::Blocks(blocks) = manifest.members() else {
            panic!()
        };
        let original = content
            .seal_block(blocks[0], &vec![0; MAX_BLOCK])
            .await
            .unwrap();
        let tail = content.seal_block(blocks[2], &vec![0x42]).await.unwrap();
        let mut hash = Sha256::new();
        for (&block, bytes) in blocks.iter().zip([&original, &original, &tail]) {
            hash.update(content.open_block(block, bytes).await.unwrap());
        }
        assert_eq!(hash.finalize().as_slice(), manifest.file().sha256);
    });
}
