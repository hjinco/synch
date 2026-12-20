use super::*;

#[test]
fn settings_aliases_cannot_override_a_private_path_or_disabled_category() {
    let mut rules = rules();
    rules.vault_config_rules.main_settings = false;
    for file in [
        ".Settings/app.json",
        ".settings/WORKSPACE.json",
        ".settings/plugins/Synch/data.json",
        ".settings/themes/.GIT/config",
        ".settings/app.SYNC-CONFLICT-2026.json",
    ] {
        assert_eq!(rules.config_path(file), ConfigPath::Private, "{file}");
    }
    assert_eq!(
        rules.config_path(".settings/APP.json"),
        ConfigPath::Disabled
    );
    assert_eq!(
        rules.config_path(".settings/graph.json"),
        ConfigPath::Enabled
    );
    assert_eq!(rules.config_path("notes/app.json"), ConfigPath::Ordinary);
}

#[test]
fn config_categories_only_apply_inside_the_active_config_directory() {
    let mut config = rules().vault_config_rules;
    for file in [
        "app.json",
        "appearance.json",
        "hotkeys.json",
        "core-plugins.json",
        "core-plugins-migration.json",
        "community-plugins.json",
        "graph.json",
        "snippets/tweaks.css",
        "themes/theme.json",
        "plugins/calendar/manifest.json",
        "plugins/calendar/main.js",
        "plugins/calendar/styles.css",
        "plugins/calendar/data.json",
    ] {
        let path = format!(".obsidian/{file}");
        assert!(config.includes(&path, ".obsidian"), "{path}");
        assert!(!config.includes(&path, ".obsidian-mobile"), "{path}");
    }
    assert!(config.includes(".obsidian-mobile/app.json", ".obsidian-mobile"));
    config.enabled = false;
    assert!(!config.includes(".obsidian/app.json", ".obsidian"));
}

#[test]
fn core_plugin_data_cannot_override_disabled_root_settings() {
    let config = ConfigRules {
        main_settings: false,
        appearance: false,
        hotkeys: false,
        core_plugin_list: false,
        community_plugin_list: false,
        ..rules().vault_config_rules
    };
    for file in [
        "app.json",
        "appearance.json",
        "hotkeys.json",
        "core-plugins.json",
        "core-plugins-migration.json",
        "community-plugins.json",
    ] {
        assert!(
            !config.includes(&format!(".obsidian/{file}"), ".obsidian"),
            "{file}"
        );
    }
    assert!(config.includes(".obsidian/graph.json", ".obsidian"));
}

#[test]
fn protected_paths_stay_forbidden_even_with_all_categories_enabled() {
    let config = rules().vault_config_rules;
    for path in [
        ".git/config",
        ".obsidian/workspace.json",
        ".obsidian/workspace-mobile.json",
        ".obsidian/plugins/synch/manifest.json",
        ".obsidian/plugins/synch/main.js",
        ".obsidian/plugins/synch/styles.css",
        ".obsidian/plugins/synch/data.json",
        ".obsidian/plugins/calendar/data.sync-conflict-20260424-001419.json",
    ] {
        assert!(forbidden(path, ".obsidian"), "{path}");
        assert!(!config.includes(path, ".obsidian"), "{path}");
    }
    assert!(!forbidden(".obsidian/app.json", ".obsidian"));
}
