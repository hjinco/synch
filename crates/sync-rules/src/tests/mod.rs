use super::*;

mod config;
mod files;
mod glob;
mod portable;
mod selection;

fn rules() -> PathRules {
    PathRules {
        config_dir: ".settings".into(),
        file_rules: FileRules {
            include_images: true,
            include_audio: true,
            include_videos: true,
            include_pdf: true,
            include_other_files: false,
            excluded_folders: vec!["Private".into()],
            included_hidden_folders: vec![".assets".into(), ".settings".into()],
            excluded_patterns: vec![],
            max_file_size_mb: None,
        },
        vault_config_rules: ConfigRules {
            enabled: true,
            main_settings: true,
            appearance: true,
            themes_and_snippets: true,
            hotkeys: true,
            core_plugin_list: true,
            core_plugin_data: true,
            community_plugin_list: true,
            community_plugin_files: true,
            community_plugin_data: true,
        },
    }
}

#[test]
fn alias_keys_preserve_path_structure_and_use_nfc_before_lowercasing() {
    assert_eq!(path_alias_key(" /NOTES//A.MD/ "), " /notes//a.md/ ");
    assert_eq!(path_alias_key("한글/Cafe\u{301}.MD"), "한글/café.md");
    assert_eq!(path_alias_key("İ/ΟΣ/ΟΣΑ"), "i\u{307}/ος/οσα");
    // Lowercasing J + caron produces a sequence that would compose on a second NFC pass.
    assert_eq!(path_alias_key("J\u{30c}"), "j\u{30c}");
    assert_ne!(path_alias_key("Straße"), path_alias_key("STRASSE"));
    assert_ne!(path_alias_key("Ａ"), path_alias_key("A"));
}

#[test]
fn alias_keys_keep_unicode_16_casing_across_toolchain_updates() {
    // Unicode 17 added a lowercase mapping and changed the context for final sigma.
    assert_eq!(path_alias_key("\u{a7ce}"), "\u{a7ce}");
    assert_eq!(path_alias_key("AΣʕA"), "aσʕa");
}
