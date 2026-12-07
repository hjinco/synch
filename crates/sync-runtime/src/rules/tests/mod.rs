use super::*;

mod config;
mod files;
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
