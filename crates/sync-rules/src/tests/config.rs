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

#[test]
fn includes_folder_matches_allowed_and_denied_config_subtrees() {
    let base = ConfigRules {
        enabled: true,
        main_settings: false,
        appearance: false,
        themes_and_snippets: false,
        hotkeys: false,
        core_plugin_list: false,
        core_plugin_data: false,
        community_plugin_list: false,
        community_plugin_files: false,
        community_plugin_data: false,
    };

    for enabled in [false, true] {
        for themes_and_snippets in [false, true] {
            for community_plugin_files in [false, true] {
                for community_plugin_data in [false, true] {
                    let config = ConfigRules {
                        enabled,
                        themes_and_snippets,
                        community_plugin_files,
                        community_plugin_data,
                        ..base
                    };
                    let plugins_allowed =
                        enabled && (community_plugin_files || community_plugin_data);
                    let themes_allowed = enabled && themes_and_snippets;

                    // Allowed/conditional folders
                    assert_eq!(
                        config.includes_folder(".obsidian/themes", ".obsidian"),
                        themes_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/themes/Minimal", ".obsidian"),
                        themes_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/themes/Minimal/nested", ".obsidian"),
                        themes_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/snippets", ".obsidian"),
                        themes_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/snippets/custom/sub", ".obsidian"),
                        themes_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/plugins", ".obsidian"),
                        plugins_allowed
                    );
                    assert_eq!(
                        config.includes_folder(".obsidian/plugins/calendar", ".obsidian"),
                        plugins_allowed
                    );

                    // Always-denied folders regardless of flags
                    for denied_folder in [
                        ".obsidian",
                        ".obsidian-mobile/themes",
                        ".obsidian/cache",
                        ".obsidian/backups",
                        ".obsidian/themes-old",
                        ".obsidian/snippets-old",
                        ".obsidian/plugins-disabled",
                        ".obsidian/plugins/synch",
                        ".obsidian/plugins/synch/",
                        ".obsidian/plugins/synch/cache",
                        ".obsidian/plugins/calendar/cache",
                        ".obsidian/plugins/calendar/cache/nested",
                        ".obsidian/plugins/calendar/.git",
                        ".obsidian/plugins/.git",
                        ".obsidian/plugins/.trash",
                        ".obsidian/plugins/.synch",
                        ".obsidian/plugins/.SYNCH",
                        ".obsidian/plugins/node_modules",
                        ".obsidian/themes/.git",
                        ".obsidian/themes/Minimal/node_modules",
                        ".obsidian/snippets/.trash",
                        ".obsidian/themes/foo.sync-conflict-20260424-001419",
                        ".obsidian/plugins/cal.sync-conflict-20260424-001419",
                    ] {
                        assert!(
                            !config.includes_folder(denied_folder, ".obsidian"),
                            "expected {denied_folder} to be denied for {config:?}"
                        );
                    }

                    // Parity check: every file included by ConfigRules::includes must have all
                    // ancestor folders inside config_dir included by ConfigRules::includes_folder.
                    for sample_file in [
                        ".obsidian/themes/Minimal/theme.css",
                        ".obsidian/themes/Minimal/sub/font.woff2",
                        ".obsidian/snippets/tweaks.css",
                        ".obsidian/snippets/sub/tweaks.css",
                        ".obsidian/plugins/calendar/manifest.json",
                        ".obsidian/plugins/calendar/main.js",
                        ".obsidian/plugins/calendar/styles.css",
                        ".obsidian/plugins/calendar/data.json",
                        ".obsidian/plugins/calendar/cache/index.bin",
                        ".obsidian/plugins/synch/data.json",
                        ".obsidian/themes/.git/config",
                        ".obsidian/themes/a.sync-conflict-1/theme.css",
                    ] {
                        if config.includes(sample_file, ".obsidian") {
                            let mut parts: Vec<&str> = sample_file.split('/').collect();
                            parts.pop();
                            while parts.len() > 1 {
                                let ancestor = parts.join("/");
                                assert!(
                                    config.includes_folder(&ancestor, ".obsidian"),
                                    "ancestor {ancestor} must be included for {sample_file} under {config:?}"
                                );
                                parts.pop();
                            }
                        }
                    }
                }
            }
        }
    }

    // Custom config_dir support
    let enabled = ConfigRules {
        enabled: true,
        themes_and_snippets: true,
        community_plugin_files: true,
        ..base
    };
    assert!(enabled.includes_folder(".obsidian-mobile/plugins/calendar", ".obsidian-mobile"));
    assert!(!enabled.includes_folder(".obsidian-mobile/plugins/synch", ".obsidian-mobile"));
    assert!(!enabled.includes_folder(".obsidian/plugins/calendar", ".obsidian-mobile"));
}
