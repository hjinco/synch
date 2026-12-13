use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Code {
    EmptyPath,
    EmptyComponent,
    DotComponent,
    WindowsReservedCharacter,
    WindowsControlCharacter,
    WindowsTrailingSpaceOrDot,
    WindowsReservedName,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Violation<'a> {
    pub code: Code,
    pub component: Option<&'a str>,
    pub component_index: Option<usize>,
}

fn device_name(component: &str) -> bool {
    let (name, ext) = component.split_once('.').unwrap_or((component, ""));
    if ext.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return false;
    }
    let name = name.trim_end_matches(' ').to_ascii_uppercase();
    matches!(
        name.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || name
        .strip_prefix("COM")
        .or_else(|| name.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

pub fn violations(path: &str) -> Vec<Violation<'_>> {
    use Code::*;
    if path.is_empty() {
        return vec![Violation {
            code: EmptyPath,
            component: None,
            component_index: None,
        }];
    }
    let mut result = Vec::new();
    for (i, s) in path.split('/').enumerate() {
        let mut add = |code| {
            result.push(Violation {
                code,
                component: Some(s),
                component_index: Some(i),
            })
        };
        if s.is_empty() {
            add(EmptyComponent);
            continue;
        }
        if matches!(s, "." | "..") {
            add(DotComponent);
        }
        if s.contains(['<', '>', ':', '"', '\\', '|', '?', '*']) {
            add(WindowsReservedCharacter);
        }
        if s.bytes().any(|b| b < 32) {
            add(WindowsControlCharacter);
        }
        if s.ends_with([' ', '.']) {
            add(WindowsTrailingSpaceOrDot);
        }
        if device_name(s) {
            add(WindowsReservedName);
        }
    }
    result
}

pub fn portable(path: &str) -> bool {
    violations(path).is_empty()
}
