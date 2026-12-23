use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=../scenarios");
    let groups: Vec<String> =
        serde_json::from_str(&fs::read_to_string("../scenarios/index.json").unwrap()).unwrap();
    let mut cases = Vec::new();
    for group in groups {
        let path = format!("../scenarios/{group}.json");
        let data = fs::read_to_string(&path).expect(&path);
        let entries: Vec<serde_json::Value> = serde_json::from_str(&data).expect(&path);
        assert!(!entries.is_empty(), "empty scenario group: {group}");
        cases.extend(entries);
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("scenarios.json"),
        serde_json::to_vec(&cases).unwrap(),
    )
    .unwrap();
}
