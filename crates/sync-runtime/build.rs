// A compatibility label, never an authority to fetch or execute code.
// Use the same source identity on native and Wasm, even in a dirty checkout.
use std::{env, fs, path::Path};

fn sources(path: &Path, id: &mut u64) {
    let mut entries: Vec<_> = fs::read_dir(path)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    entries.sort();
    for entry in entries {
        if entry.ends_with("tests") || entry.ends_with("tests.rs") {
            continue;
        }
        if entry.is_dir() {
            sources(&entry, id);
        } else if entry.extension().is_some_and(|ext| ext == "rs") {
            let file = fs::read_to_string(&entry).unwrap().replace("\r\n", "\n");
            let name = entry.to_str().unwrap().replace('\\', "/");
            for byte in name.bytes().chain([0]).chain(file.bytes()).chain([0]) {
                *id = (*id ^ u64::from(byte)).wrapping_mul(0x100000001b3);
            }
        }
    }
}

fn main() {
    let mut id = 0xcbf29ce484222325;
    for root in ["src", "../sync-core/src", "../sync-trace/src"] {
        println!("cargo:rerun-if-changed={root}");
        sources(Path::new(root), &mut id);
    }
    let output = env::var_os("OUT_DIR").unwrap();
    fs::write(Path::new(&output).join("engine.rs"), format!("{id}u64")).unwrap();
}
