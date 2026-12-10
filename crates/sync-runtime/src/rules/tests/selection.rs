use super::*;

#[test]
fn tombstones_bypass_portability_but_respect_protected_paths() {
    let rules = rules();
    assert!(!rules.select("Notes/a:b.md", false).accept_remote);
    assert!(rules.select("Notes/a:b.md", true).accept_remote);
    for path in [
        ".assets/.git/config",
        ".settings/plugins/synch/data.json",
        ".settings/workspace.json",
        ".hidden/file.md",
        "node_modules/a.md",
    ] {
        for deleted in [true, false] {
            let selection = rules.select(path, deleted);
            assert!(
                !selection.included && !selection.accept_remote && !selection.prefer_remote,
                "{path}"
            );
        }
    }
}

#[test]
fn local_exclusion_and_remote_eligibility_are_independent() {
    let mut rules = rules();
    let private = rules.select("Private/a.md", false);
    assert!(private.excluded_by_device && !private.included && private.accept_remote);
    assert!(rules.select("Private2/a.md", false).included);
    rules.file_rules.excluded_folders.clear();
    let included = rules.select("Private/a.md", false);
    assert!(included.included && !included.excluded_by_device && included.accept_remote);
    assert!(rules.select(".assets/사진.PNG", false).included);
    let config = rules.select(".settings/plugins/example/data.json", false);
    assert!(
        config.managed_config && config.included && config.prefer_remote && config.accept_remote
    );
    assert!(
        !rules
            .select(".settings/plugins/example/nested/data.json", false)
            .included
    );
}

#[test]
fn only_selected_config_prefers_the_remote_version() {
    let mut rules = rules();
    let note = rules.select("Notes/daily.md", false);
    assert!(note.included && note.accept_remote && !note.prefer_remote);
    for path in [".settings/app.json", ".settings/graph.json"] {
        let config = rules.select(path, false);
        assert!(
            config.included && config.accept_remote && config.prefer_remote,
            "{path}"
        );
    }
    assert!(
        !rules
            .select(".settings/workspace.json", false)
            .prefer_remote
    );
    rules.vault_config_rules.enabled = false;
    rules.file_rules.include_other_files = true;
    let disabled = rules.select(".settings/app.json", false);
    assert!(disabled.managed_config);
    assert!(!disabled.included && !disabled.accept_remote && !disabled.prefer_remote);
}

#[test]
fn inactive_config_folders_follow_the_hidden_folder_allowlist() {
    let mut rules = rules();
    rules.config_dir = ".obsidian-mobile".into();
    rules.file_rules.include_other_files = true;
    rules.file_rules.included_hidden_folders.clear();
    for path in [
        ".obsidian/app.json",
        ".obsidian/workspace.json",
        ".obsidian-mobile/app.json",
    ] {
        assert!(!forbidden(path, &rules.config_dir), "{path}");
    }
    assert!(
        rules
            .select(".obsidian-mobile/app.json", false)
            .accept_remote
    );
    for path in [".obsidian/app.json", ".assets/image.png"] {
        let hidden = rules.select(path, false);
        assert!(!hidden.included && !hidden.accept_remote && !hidden.managed_config);
    }
    rules.file_rules.included_hidden_folders = vec![".obsidian".into(), ".assets".into()];
    for path in [".obsidian/app.json", ".assets/image.png"] {
        let selected = rules.select(path, false);
        assert!(selected.included && selected.accept_remote && !selected.managed_config);
    }
    rules.config_dir = ".obsidian".into();
    rules.vault_config_rules.enabled = false;
    assert!(!rules.select(".obsidian/app.json", false).included);
}

#[test]
fn unknown_conflict_settings_preserve_a_copy() {
    use crate::conflict::{Policy, conflict_policy};
    assert!(matches!(
        conflict_policy("prefer-remote"),
        Policy::PreferRemote
    ));
    for value in ["conflict-copy", "", "unknown"] {
        assert!(matches!(conflict_policy(value), Policy::ConflictCopy));
    }
}

#[test]
fn polling_tracks_both_hidden_folders_and_config() {
    let mut rules = rules();
    rules.vault_config_rules.enabled = false;
    assert!(rules.needs_polling());
    rules.file_rules.included_hidden_folders.clear();
    assert!(!rules.needs_polling());
    rules.vault_config_rules.enabled = true;
    assert!(rules.needs_polling());
}
