use super::{PathClass, classify, normalize};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRules {
    pub include_images: bool,
    pub include_audio: bool,
    pub include_videos: bool,
    pub include_pdf: bool,
    pub include_other_files: bool,
    pub excluded_folders: Vec<String>,
    pub included_hidden_folders: Vec<String>,
}

pub fn hidden(path: &str) -> bool {
    path.split('/').any(|s| s.starts_with('.'))
}

pub fn under(path: &str, folders: &[String]) -> bool {
    folders.iter().any(|f| {
        path.strip_prefix(f)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

pub fn normalize_folders(entries: &[String], want_hidden: bool, dir: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    entries
        .iter()
        .map(|s| normalize(s))
        .filter(|p| {
            !p.is_empty()
                && hidden(p) == want_hidden
                && classify(p, dir) == PathClass::Normal
                && seen.insert(*p)
        })
        .map(str::to_owned)
        .collect()
}

// The host sorts using its locale before pruning descendants.
pub fn prune(sorted: Vec<String>) -> Vec<String> {
    let mut result = Vec::new();
    for path in sorted {
        if !under(&path, &result) {
            result.push(path);
        }
    }
    result
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or_default()
}

pub fn auto_merge(path: &str) -> bool {
    basename(path)
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && ext.eq_ignore_ascii_case("md"))
}

pub fn requires_base(path: &str, deleted: bool, has_blob: bool) -> bool {
    !deleted && has_blob && auto_merge(path)
}

fn extension(path: &str) -> String {
    basename(path)
        .rsplit_once('.')
        .map_or_else(String::new, |(_, ext)| ext.to_ascii_lowercase())
}

fn image_extension(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "heic" | "bmp" | "ico"
    )
}

pub fn image(path: &str) -> bool {
    image_extension(&extension(path))
}

const MARKER: &str = ".sync-conflict-";
fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

// Match exactly YYYYMMDD-HHMMSS[-counter][.extension].
fn conflict_parts(name: &str) -> Option<(&str, &str)> {
    name.match_indices(MARKER).find_map(|(i, _)| {
        let suffix = &name[i + MARKER.len()..];
        let (stamp, ext) = suffix.split_at(suffix.find('.').unwrap_or(suffix.len()));
        if ext == "." || ext.bytes().skip(1).any(|b| b == b'.') {
            return None;
        }
        let mut parts = stamp.split('-');
        let date = parts.next()?;
        let time = parts.next()?;
        (date.len() == 8
            && digits(date)
            && time.len() == 6
            && digits(time)
            && parts.next().is_none_or(digits)
            && parts.next().is_none())
        .then_some((&name[..i], ext))
    })
}

pub fn conflict_original(path: &str) -> Option<String> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    let (stem, ext) = conflict_parts(name)?;
    if stem.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some(if parent.is_empty() {
        format!("{stem}{ext}")
    } else {
        format!("{parent}/{stem}{ext}")
    })
}

impl FileRules {
    pub fn includes(&self, path: &str, dir: &str) -> bool {
        let path = normalize(path);
        classify(path, dir) == PathClass::Normal && self.includes_normal(path)
    }

    pub(super) fn allows_hidden(&self, path: &str) -> bool {
        !hidden(path) || under(path, &self.included_hidden_folders)
    }

    fn includes_normal(&self, path: &str) -> bool {
        if path.is_empty()
            || conflict_parts(basename(path)).is_some()
            || under(path, &self.excluded_folders)
            || !self.allows_hidden(path)
        {
            return false;
        }
        match extension(path).as_str() {
            "md" => true,
            ext if image_extension(ext) => self.include_images,
            "mp3" | "m4a" | "wav" | "flac" | "ogg" | "aac" => self.include_audio,
            "mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" => self.include_videos,
            "pdf" => self.include_pdf,
            _ => self.include_other_files,
        }
    }
}
