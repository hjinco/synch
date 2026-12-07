use super::*;

#[test]
fn normalization_preserves_js_whitespace_and_folder_boundaries() {
    assert_eq!(normalize("\u{feff} //노트//a.md/ "), "노트//a.md");
    assert_eq!(normalize("\u{85}a"), "\u{85}a");
    let entries = [
        " /.assets/ ",
        ".assets",
        ".assets/sub",
        ".settings",
        ".git",
        "visible",
    ]
    .map(String::from);
    assert_eq!(
        prune(normalize_folders(&entries, true, ".settings")),
        [".assets"]
    );
}

#[test]
fn hidden_allowlist_cannot_override_reserved_or_managed_paths() {
    let mut files = rules().file_rules;
    files.include_other_files = true;
    files.included_hidden_folders = [
        ".assets",
        "Notes/.attachments",
        ".obsidian",
        ".git",
        "Notes/.trash",
    ]
    .map(String::from)
    .into();
    for path in [
        "Notes/daily.md",
        ".assets/image.png",
        "Notes/.attachments/data.json",
    ] {
        assert!(files.includes(path, ".obsidian"), "{path}");
    }
    for path in [
        ".unlisted/file.md",
        ".obsidian/app.json",
        ".obsidian/workspace.json",
        ".obsidian/snippets/tweaks.css",
        ".obsidian/plugins/calendar/data.json",
        ".obsidian/plugins/synch/data.json",
        ".git/config",
        "Notes/.trash/daily.md",
    ] {
        assert!(!files.includes(path, ".obsidian"), "{path}");
    }
    assert!(files.includes(".obsidian/app.json", ".obsidian-mobile"));
    assert!(!files.includes(".obsidian-mobile/app.json", ".obsidian-mobile"));
}

#[test]
fn attachment_categories_override_the_other_files_switch() {
    let mut files = rules().file_rules;
    files.include_images = false;
    files.include_audio = false;
    files.include_videos = false;
    for other in [false, true] {
        files.include_other_files = other;
        for path in [
            "Attachments/image.png",
            "Attachments/sound.mp3",
            "Attachments/movie.mp4",
        ] {
            assert!(!files.includes(path, ""), "{path}");
        }
        assert!(files.includes("Attachments/guide.pdf", ""));
        for path in ["Data/archive.zip", "Data/no-extension"] {
            assert_eq!(files.includes(path, ""), other, "{path}");
        }
    }
}

#[test]
fn excluded_folders_only_match_whole_components() {
    let mut files = rules().file_rules;
    files.excluded_folders = vec!["Archive".into(), "Attachments/raw".into()];
    assert!(!files.includes("Archive/note.md", ""));
    assert!(!files.includes("Attachments/raw/image.png", ""));
    assert!(files.includes("Attachments/kept/image.png", ""));
    assert!(files.includes("Archives/note.md", ""));
}

#[test]
fn folder_lists_filter_reserved_paths_and_deduplicate_before_host_sorting() {
    let entries = [
        " Archive ",
        "/Archive/",
        "Attachments/raw",
        " .assets ",
        "/.assets/",
        "Notes/.attachments",
        ".obsidian",
        ".git",
        "node_modules",
    ]
    .map(String::from);
    assert_eq!(
        normalize_folders(&entries, false, ""),
        ["Archive", "Attachments/raw"]
    );
    assert_eq!(
        normalize_folders(&entries, true, ".obsidian"),
        [".assets", "Notes/.attachments"]
    );
    assert_eq!(
        normalize_folders(&[".obsidian".into()], true, ".obsidian-mobile"),
        [".obsidian"]
    );
}

#[test]
fn pruning_sorted_folders_keeps_siblings_and_removes_nested_descendants() {
    let paths = ["A", "A/B", "A/B/C", "D", "Foo", "Foo/Bar", "Foobar"].map(String::from);
    assert_eq!(prune(paths.into()), ["A", "D", "Foo", "Foobar"]);
}

#[test]
fn conflict_copies_are_excluded_and_map_back_to_the_original() {
    let mut files = rules().file_rules;
    files.include_other_files = true;
    files.included_hidden_folders = vec![".obsidian".into()];
    for (copy, original) in [
        ("note.sync-conflict-20260424-001419.md", "note.md"),
        (
            "Folder/note.sync-conflict-20260424-001419.md",
            "Folder/note.md",
        ),
        (
            "Folder/note.sync-conflict-20260424-001419-2.md",
            "Folder/note.md",
        ),
        (
            ".obsidian/plugins/calendar/data.sync-conflict-20260424-001419.json",
            ".obsidian/plugins/calendar/data.json",
        ),
        ("noext.sync-conflict-20260424-001419", "noext"),
        ("image.sync-conflict-20260424-001419.png", "image.png"),
        (
            "a/b/c/deep.sync-conflict-20260424-001419.markdown",
            "a/b/c/deep.markdown",
        ),
        ("my.note.sync-conflict-20260424-001419.md", "my.note.md"),
        ("한글/a.b.sync-conflict-20261207-120000-2.MD", "한글/a.b.MD"),
    ] {
        assert_eq!(conflict_original(copy).as_deref(), Some(original), "{copy}");
        assert!(!files.includes(copy, ""), "{copy}");
    }
}

#[test]
fn incomplete_or_ambiguous_markers_are_not_conflict_copies() {
    for path in [
        "note.md",
        "note.sync-conflict.md",
        "",
        "a.sync-conflict-20261207-120000-.md",
        "a.sync-conflict-20261207-120000.tar.gz",
        "a.sync-conflict-１２３４５６７８-120000.md",
    ] {
        assert_eq!(conflict_original(path), None, "{path}");
    }
}

#[test]
fn image_detection_uses_the_final_filename_extension() {
    for path in [
        "Attachments/diagram.png",
        "photo.JPG",
        "image.sync-conflict-20260424-001419.webp",
    ] {
        assert!(image(path), "{path}");
    }
    for path in ["note.md", "png", "Folder.png/note"] {
        assert!(!image(path), "{path}");
    }
}

#[test]
fn merge_bases_require_a_live_markdown_file_with_a_blob() {
    assert!(requires_base("a.MD", false, true));
    assert!(!requires_base(".md", false, true));
    assert!(!requires_base("a.md", true, true));
    assert!(!requires_base("a.md", false, false));
}
