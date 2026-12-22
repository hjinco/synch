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
    let name = name.trim_end_matches(' ');
    let reserved = match name.len() {
        3 => ["CON", "PRN", "AUX", "NUL"]
            .iter()
            .any(|s| name.eq_ignore_ascii_case(s)),
        4 | 5 => name.split_at_checked(3).is_some_and(|(prefix, number)| {
            (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
                && (matches!(number.as_bytes(), [b'0'..=b'9']) || matches!(number, "¹" | "²" | "³"))
        }),
        6 => name.eq_ignore_ascii_case("CONIN$"),
        7 => name.eq_ignore_ascii_case("CONOUT$"),
        _ => false,
    };
    reserved && !ext.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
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
        if s.bytes()
            .any(|b| matches!(b, b'<' | b'>' | b':' | b'"' | b'\\' | b'|' | b'?' | b'*'))
        {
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
