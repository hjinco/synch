// Comparison runs pin this host across revisions. Keep the same sources and
// select the signature of the checkout's runtime at compile time.
fn main() {
    println!("cargo::rustc-check-cfg=cfg(synch_legacy_direction)");
    let platform = "../../crates/sync-runtime/src/transfer/v3/host.rs";
    println!("cargo::rerun-if-changed={platform}");
    if std::fs::read_to_string(platform)
        .is_ok_and(|source| source.contains("fn session(&self, path: &str, upload: bool)"))
    {
        println!("cargo::rustc-cfg=synch_legacy_direction");
    }
}
