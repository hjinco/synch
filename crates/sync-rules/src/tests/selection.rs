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
fn polling_tracks_both_hidden_folders_and_config() {
    let mut rules = rules();
    rules.vault_config_rules.enabled = false;
    assert!(rules.needs_polling());
    rules.file_rules.included_hidden_folders.clear();
    assert!(!rules.needs_polling());
    rules.vault_config_rules.enabled = true;
    assert!(rules.needs_polling());
}

#[test]
fn local_checks_keep_reserved_paths_hidden_after_trimming_slashes() {
    let rules = rules();
    // The first trim leaves the space or BOM behind. The second check
    // recognizes the reserved folder even though the filename ends in .md.
    for path in [
        "/ .git/note.md",
        "/\u{feff}.settings/note.md",
        "/\u{a0}.synch/note.md",
    ] {
        assert!(!rules.included(path), "{path}");
        assert!(rules.excluded_by_device(path), "{path}");
    }
    // JavaScript trim leaves U+0085 intact, so this is a distinct folder.
    assert!(rules.included("/\u{85}.git/note.md"));
}

#[test]
fn local_checks_match_the_full_policy_and_original_file_rules() {
    let mut rules = rules();
    for config_dir in [".settings", "settings", " 설정 ", "", "/.settings/"] {
        rules.config_dir = config_dir.into();
        for path in [
            "",
            "/",
            "Notes/한글.md",
            "note:1.md",
            "CON.md",
            "Private/a.md",
            "Private2/a.md",
            "photo.jpg",
            ".assets/X.PNG",
            "Notes/file.bin",
            "Notes/.trash/a.md",
            ".git/a.md",
            ".SYNCH/a.md",
            "node_modules/a.md",
            "note.sync-conflict-20261028-010203.md",
            ".settings/app.json",
            ".settings/workspace.json",
            ".settings/plugins/synch/data.json",
            ".Settings/plugins/synch/data.json",
            "settings/app.json",
            " 설정 /app.json",
            "/ Private/a.md /",
            "/ .git/a.md /",
            "/ .settings/app.json /",
            " /.settings/app.json/ ",
        ] {
            let class = classify(path, config_dir);
            let selected = match class {
                PathClass::Normal => rules.file_rules.includes(path, config_dir),
                PathClass::ReservedConfigManaged => {
                    rules.vault_config_rules.includes(path, config_dir)
                }
                PathClass::ReservedNeverSync => false,
            };
            let included = selected && !forbidden(path, config_dir);
            let excluded = class == PathClass::Normal && !selected;
            assert_eq!(rules.included(path), included, "{config_dir:?} {path:?}");
            assert_eq!(
                rules.excluded_by_device(path),
                excluded,
                "{config_dir:?} {path:?}"
            );
            for deleted in [true, false] {
                let policy = rules.select(path, deleted);
                assert_eq!(policy.included, included, "{config_dir:?} {path:?}");
                assert_eq!(
                    policy.excluded_by_device, excluded,
                    "{config_dir:?} {path:?}"
                );
            }
        }
    }
}
