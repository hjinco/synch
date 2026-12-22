use super::*;

#[test]
fn portable_errors_keep_component_order_and_all_violations() {
    let errors = violations("한글/../COM².txt//a?:\u{1} ");
    assert_eq!(
        errors.iter().map(|e| e.code).collect::<Vec<_>>(),
        [
            Code::DotComponent,
            Code::WindowsTrailingSpaceOrDot,
            Code::WindowsReservedName,
            Code::EmptyComponent,
            Code::WindowsReservedCharacter,
            Code::WindowsControlCharacter,
            Code::WindowsTrailingSpaceOrDot,
        ]
    );
    assert_eq!(errors[2].component, Some("COM².txt"));
    assert_eq!(errors[2].component_index, Some(2));
    assert_eq!(violations("")[0].component, None);
}

#[test]
fn portable_paths_allow_unicode_and_hidden_components() {
    for path in [
        "Notes/2026-09-13.md",
        "日本語/😀.md",
        ".obsidian/plugins/example/data.json",
    ] {
        assert!(violations(path).is_empty(), "{path}");
        assert!(portable(path), "{path}");
    }
}

#[test]
fn invalid_paths_report_the_specific_platform_constraint() {
    use Code::*;
    for (path, code) in [
        ("", EmptyPath),
        ("Notes/a:b.md", WindowsReservedCharacter),
        ("Notes/a\\b.md", WindowsReservedCharacter),
        ("Notes/a\u{1}b.md", WindowsControlCharacter),
        ("Notes/note.md ", WindowsTrailingSpaceOrDot),
        ("Notes/NUL.md", WindowsReservedName),
        ("COM¹", WindowsReservedName),
        ("Notes/CONIN$", WindowsReservedName),
        ("Notes/CONOUT$.log", WindowsReservedName),
        ("Notes//file.md", EmptyComponent),
        ("Notes/../file.md", DotComponent),
    ] {
        assert!(!portable(path), "{path:?}");
        assert!(violations(path).iter().any(|v| v.code == code), "{path:?}");
    }
}

#[test]
fn reserved_names_ignore_ascii_case_and_spaces_before_the_extension() {
    for device in [
        "con", "pRn", "AuX", "NuL", "ConIn$", "conout$", "Com0", "Lpt9", "lPt¹", "cOM²", "Com³",
    ] {
        for suffix in ["", ".md", "   .a.b"] {
            let path = format!("자료/{device}{suffix}");
            assert!(
                violations(&path)
                    .iter()
                    .any(|v| v.code == Code::WindowsReservedName),
                "{path}"
            );
        }
    }
    for name in [
        "Conic",
        "AUX1",
        "com10",
        "com⁴",
        "LPT٠",
        "a한",
        "한a",
        "😀",
        "CöM1",
        "한글.md",
    ] {
        assert!(portable(name), "{name}");
    }
    assert!(portable("com1.a\u{2028}b"));
}
