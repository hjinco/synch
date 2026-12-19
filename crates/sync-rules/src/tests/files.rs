use super::*;
use std::collections::HashSet;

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
fn v3_conflict_copies_pair_with_the_original_and_still_sync() {
    let mut files = rules().file_rules;
    files.include_other_files = true;
    let id = "00000000-0000-4000-8000-000000000123";
    for (name, original) in [
        (format!("한글/a.b (conflict {id}).md"), "한글/a.b.md"),
        (format!("a.b/photo (conflict {id}).png"), "a.b/photo.png"),
        (format!("notes/raw (conflict {id})"), "notes/raw"),
    ] {
        assert_eq!(conflict_original(&name).as_deref(), Some(original));
        assert!(files.includes(&name, ""));
    }
    for name in [
        "a (conflict someone).md".to_owned(),
        format!("a (conflict {id}).tar.gz"),
        format!("a (conflict {id}).md/note"),
        format!(" (conflict {id}).md"),
        format!("a (conflict {id})."),
        format!("a.md (conflict {id})"),
    ] {
        assert_eq!(conflict_original(&name), None);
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
fn only_markdown_notes_select_text_merge_and_replacement() {
    for path in [
        "a.MD",
        "Folder/노트.mD",
        ".hidden.md",
        "diagram.excalidraw.md",
    ] {
        assert_eq!(
            merge_strategy(path),
            Some(sync_merge::MergeStrategy::Text),
            "{path}"
        );
        assert!(auto_merge(path), "{path}");
        assert!(cache_merge_base(path), "{path}");
        assert!(supports_text_replacement(path), "{path}");
    }
    for path in [
        ".md",
        "Folder/.MD",
        "note.md/asset",
        "note.md.txt",
        "settings.json",
        "board.canvas",
        "table.base",
        "theme.css",
        "image.png",
        "README",
    ] {
        assert_eq!(merge_strategy(path), None, "{path}");
        assert!(!auto_merge(path), "{path}");
        assert!(!cache_merge_base(path), "{path}");
        assert!(!supports_text_replacement(path), "{path}");
    }
}

#[test]
fn merge_bases_require_a_live_markdown_file_with_a_blob() {
    assert!(requires_base("a.MD", false, true));
    assert!(!requires_base(".md", false, true));
    assert!(!requires_base("a.md", true, true));
    assert!(!requires_base("a.md", false, false));
}

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    use std::task::{Context, Poll, Waker};
    let mut future = std::pin::pin!(future);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut cx) {
            return value;
        }
    }
}

// Resolve on the second poll so concurrent callers interleave.
async fn yield_once() {
    let mut yielded = false;
    std::future::poll_fn(|_| {
        if std::mem::replace(&mut yielded, true) {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await
}

const AT: LocalTime = LocalTime {
    year: 2026,
    month: 1,
    day: 2,
    hour: 3,
    minute: 4,
    second: 5,
};

#[test]
fn conflict_copy_names_insert_the_marker_before_the_final_extension() {
    for (path, first) in [
        ("note.md", "note.sync-conflict-20260102-030405.md"),
        (
            "Folder/note.en.md",
            "Folder/note.en.sync-conflict-20260102-030405.md",
        ),
        ("a.tar.gz", "a.tar.sync-conflict-20260102-030405.gz"),
        ("noext", "noext.sync-conflict-20260102-030405"),
        (".hidden", ".hidden.sync-conflict-20260102-030405"),
        (
            "dir.v2/README",
            "dir.v2/README.sync-conflict-20260102-030405",
        ),
        ("한글/a.b.MD", "한글/a.b.sync-conflict-20260102-030405.MD"),
    ] {
        assert_eq!(
            conflict_copy_names(path, AT).next().as_deref(),
            Some(first),
            "{path}"
        );
    }
    let late = LocalTime {
        year: 2026,
        month: 12,
        day: 31,
        hour: 23,
        minute: 59,
        second: 58,
    };
    let names: Vec<_> = conflict_copy_names("note.md", late).take(3).collect();
    assert_eq!(
        names,
        [
            "note.sync-conflict-20261231-235958.md",
            "note.sync-conflict-20261231-235958-2.md",
            "note.sync-conflict-20261231-235958-3.md",
        ]
    );
}

#[test]
fn every_generated_conflict_copy_maps_back_to_its_original() {
    for path in [
        "note.md",
        "Folder/note.en.md",
        "a.tar.gz",
        "noext",
        ".hidden",
        "한글/a.b.MD",
    ] {
        for copy in conflict_copy_names(path, AT).take(3) {
            assert_eq!(conflict_original(&copy).as_deref(), Some(path), "{copy}");
            assert!(!rules().file_rules.includes(&copy, ""), "{copy}");
        }
    }
}

#[test]
fn available_conflict_copy_checks_successive_names_with_one_timestamp() {
    let mut checked = Vec::new();
    let path = block_on(available_conflict_copy(
        "Folder/note.en.md",
        AT,
        &(),
        async |candidate: &str| {
            checked.push(candidate.to_owned());
            Ok::<_, ()>(checked.len() < 3)
        },
    ));
    let base = "Folder/note.en.sync-conflict-20260102-030405";
    assert_eq!(
        checked,
        [
            format!("{base}.md"),
            format!("{base}-2.md"),
            format!("{base}-3.md")
        ]
    );
    assert_eq!(path, Ok(format!("{base}-3.md")));
}

#[test]
fn available_conflict_copy_propagates_lookup_errors() {
    let result = block_on(available_conflict_copy(
        "note.md",
        AT,
        &(),
        async |_: &str| Err("stat failed"),
    ));
    assert_eq!(result, Err("stat failed"));
}

#[test]
fn parallel_conflict_copies_claim_distinct_names_in_an_empty_vault() {
    let claims = std::cell::RefCell::new(HashSet::new());
    let allocate = || {
        available_conflict_copy("note.md", AT, &claims, async |_: &str| {
            yield_once().await;
            Ok::<_, ()>(false)
        })
    };
    let (first, second) = block_on(futures_util::future::join(allocate(), allocate()));
    let paths = [first.unwrap(), second.unwrap()];
    assert_eq!(
        paths,
        [
            "note.sync-conflict-20260102-030405.md",
            "note.sync-conflict-20260102-030405-2.md"
        ]
    );
    assert_eq!(*claims.borrow(), HashSet::from(paths));
}

#[test]
fn claimed_conflict_copy_names_are_skipped_without_a_lookup() {
    let claims = std::cell::RefCell::new(HashSet::from([
        "note.sync-conflict-20260102-030405.md".to_owned()
    ]));
    let mut checked = Vec::new();
    let path = block_on(available_conflict_copy(
        "note.md",
        AT,
        &claims,
        async |candidate: &str| {
            checked.push(candidate.to_owned());
            Ok::<_, ()>(false)
        },
    ));
    assert_eq!(
        path.as_deref(),
        Ok("note.sync-conflict-20260102-030405-2.md")
    );
    assert_eq!(checked, ["note.sync-conflict-20260102-030405-2.md"]);
}

#[test]
fn only_the_configured_root_is_managed_and_nested_git_is_always_reserved() {
    assert!(classify(".custom/app.json", ".custom") == PathClass::ReservedConfigManaged);
    assert!(classify(".custom/app.json", "") == PathClass::Normal);
    assert!(classify("folder/.custom/app.json", ".custom") == PathClass::Normal);
    assert!(classify("folder/.git/config", "") == PathClass::ReservedNeverSync);
    assert!(classify(".custom/.git/config", ".custom") == PathClass::ReservedNeverSync);
}
