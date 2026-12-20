use super::*;
use crate::test_support::run;
use sync_content::ports::Hash;
use sync_resources::memory::{ByteBudget, ContentReservation};

/// The stat and read can observe different versions of the file.
struct File {
    estimated: f64,
    budget: ByteBudget<Vec<u8>, String>,
}

impl Hash for File {
    type Bytes = Vec<u8>;
    type Error = String;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), String> {
        assert_eq!(bytes, b"abcde");
        Ok(("digest".into(), bytes))
    }
}

impl Read for File {
    async fn read(&self, _: &str) -> Result<Vec<u8>, String> {
        // Reserve the estimate before asking the host for any bytes.
        assert_eq!(self.budget.usage().retained, self.estimated * 8.);
        Ok(b"abcde".to_vec())
    }
}

impl VaultContent for File {
    type Reservation = ContentReservation<Vec<u8>, String>;
    async fn exists(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    async fn size(&self, _: &str) -> Result<f64, String> {
        Ok(self.estimated)
    }
    fn comparable(&self, _: &Vec<u8>, _: &str) -> Result<bool, String> {
        Ok(true)
    }
}

#[test]
fn reads_charge_growth_and_keep_the_estimate_when_the_file_shrinks() {
    let budget = ByteBudget::new(None, str::to_owned).unwrap();
    for (estimated, retained) in [(0., 40.), (2., 40.), (5., 40.), (6., 48.)] {
        let file = File {
            estimated,
            budget: budget.clone(),
        };
        let grant = run(budget.request(estimated * 8.)).unwrap();
        let bytes = run(file.read_for_merge("a.md", estimated, &grant)).unwrap();
        assert_eq!(bytes, b"abcde");
        assert_eq!(budget.usage().retained, retained);
        grant.release();

        let grant = run(budget.request(estimated * 8.)).unwrap();
        let (hash, verified) = run(file.verified_read("a.md", estimated, &grant)).unwrap();
        assert_eq!(hash, "digest");
        assert_eq!(verified, bytes);
        assert_eq!(budget.usage().retained, retained);
        grant.release();
        assert_eq!(budget.usage().reserved, 0.);
    }
}

#[test]
fn bounded_reads_reject_unaccounted_growth_including_digest_only_reads() {
    let file = File {
        estimated: 3.,
        budget: ByteBudget::bounded(40, str::to_owned).unwrap(),
    };
    let grant = run(file.budget.request(24.)).unwrap();
    assert!(run(file.hash_file("a.md", &grant)).is_err());
    assert_eq!(file.budget.usage().retained, 24.);
    grant.release();

    let grant = run(file.budget.request(40.)).unwrap();
    assert_eq!(run(file.hash_file("a.md", &grant)).unwrap(), "digest");
    assert_eq!(file.budget.usage().retained, 40.);
}
