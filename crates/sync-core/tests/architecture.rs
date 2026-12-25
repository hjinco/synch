//! Keep host calls and async suspension outside the decision engine.
use std::{fs, path::Path};
use syn::visit::Visit;

struct Boundary;

impl<'ast> Visit<'ast> for Boundary {
    fn visit_signature(&mut self, signature: &'ast syn::Signature) {
        assert!(
            signature.asyncness.is_none(),
            "async fn {}",
            signature.ident
        );
        syn::visit::visit_signature(self, signature);
    }

    fn visit_expr_async(&mut self, _: &'ast syn::ExprAsync) {
        panic!("async block in sync-core");
    }

    fn visit_ident(&mut self, ident: &'ast syn::Ident) {
        assert_ne!(ident.to_string(), "std", "std in sync-core");
    }
}

fn check(dir: &Path) {
    for file in fs::read_dir(dir).unwrap() {
        let path = file.unwrap().path();
        if path.is_dir() {
            check(&path);
        } else if path.extension().is_some_and(|e| e == "rs") {
            Boundary.visit_file(&syn::parse_file(&fs::read_to_string(path).unwrap()).unwrap());
        }
    }
}

#[test]
fn core_stays_synchronous_and_independent_of_host_crates() {
    assert!(include_str!("../src/lib.rs").contains("#![no_std]"));
    for line in include_str!("../Cargo.toml").lines() {
        if line.contains("dependencies") {
            assert_eq!(line.trim(), "[dev-dependencies]");
        }
    }
    check(Path::new("src"));
}
