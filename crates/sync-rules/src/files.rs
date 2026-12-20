use super::{PathClass, classify, normalize};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use sync_merge::MergeStrategy;

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileRules {
    pub include_images: bool,
    pub include_audio: bool,
    pub include_videos: bool,
    pub include_pdf: bool,
    pub include_other_files: bool,
    pub excluded_folders: Vec<String>,
    pub included_hidden_folders: Vec<String>,
    #[serde(default)]
    pub excluded_patterns: Vec<String>,
    #[serde(default)]
    pub max_file_size_mb: Option<f64>,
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

pub fn is_markdown(path: &str) -> bool {
    basename(path)
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && ext.eq_ignore_ascii_case("md"))
}

/// Select a content algorithm independently of how the host writes a file.
pub fn merge_strategy(path: &str) -> Option<MergeStrategy> {
    is_markdown(path).then_some(MergeStrategy::Text)
}

pub fn auto_merge(path: &str) -> bool {
    merge_strategy(path).is_some()
}

/// V2 retains encrypted originals locally. V3 reads authenticated history.
pub fn cache_merge_base(path: &str) -> bool {
    is_markdown(path)
}

pub fn requires_base(path: &str, deleted: bool, has_blob: bool) -> bool {
    !deleted && has_blob && cache_merge_base(path)
}

/// Allow conditional text replacement only for editor-managed notes.
/// Callers must also check the host's capabilities and the actual bytes.
pub fn supports_text_replacement(path: &str) -> bool {
    is_markdown(path)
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

// V3 copies are synced files. Recognize their stable mutation ID for
// the conflict pane without applying the v2 file exclusion to them.
fn synced_conflict_original(path: &str) -> Option<String> {
    let (prefix, suffix) = path.rsplit_once(" (conflict ")?;
    let (id, ext) = suffix.split_once(')')?;
    id.parse::<sync_content::v3::Id>().ok()?;
    let stem = basename(prefix);
    if stem.is_empty() || stem.starts_with('.') {
        return None;
    }
    if ext.is_empty() {
        if stem.contains('.') {
            return None;
        }
    } else if ext.strip_prefix('.')?.contains(['.', '/']) {
        return None;
    }
    let original = format!("{prefix}{ext}");
    (super::portable(&original) && normalize(&original) == original).then_some(original)
}

pub fn conflict_original(path: &str) -> Option<String> {
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    let Some((stem, ext)) = conflict_parts(name) else {
        return synced_conflict_original(path);
    };
    if stem.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some(if parent.is_empty() {
        format!("{stem}{ext}")
    } else {
        format!("{parent}/{stem}{ext}")
    })
}

/// Calendar fields used in a conflict filename. The host chooses the time
/// zone for the operation before formatting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalTime {
    pub year: u32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
}

/// Successive candidate names for one conflict copy, all sharing one
/// timestamp: `stem.sync-conflict-YYYYMMDD-HHMMSS[-n].ext`.
pub fn conflict_copy_names(path: &str, at: LocalTime) -> impl Iterator<Item = String> {
    let slash = path.rfind('/');
    let parent = match slash {
        Some(i) if i > 0 => &path[..=i],
        _ => "",
    };
    let name = &path[slash.map_or(0, |i| i + 1)..];
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    let LocalTime {
        year,
        month,
        day,
        hour,
        minute,
        second,
    } = at;
    let base =
        format!("{parent}{stem}{MARKER}{year}{month:02}{day:02}-{hour:02}{minute:02}{second:02}");
    let ext = ext.to_owned();
    (1u64..).map(move |attempt| match attempt {
        1 => format!("{base}{ext}"),
        n => format!("{base}-{n}{ext}"),
    })
}

/// Names already claimed by concurrent preparations in the same batch.
pub trait CopyClaims {
    fn claimed(&self, path: &str) -> bool;
    fn claim(&self, path: String);
}

impl CopyClaims for () {
    fn claimed(&self, _: &str) -> bool {
        false
    }
    fn claim(&self, _: String) {}
}

impl CopyClaims for std::cell::RefCell<HashSet<String>> {
    fn claimed(&self, path: &str) -> bool {
        self.borrow().contains(path)
    }
    fn claim(&self, path: String) {
        self.borrow_mut().insert(path);
    }
}

/// Returns the first candidate that is neither claimed nor reported as taken.
/// `taken` may have side effects, such as linking the copy into place.
pub async fn available_conflict_copy<E>(
    path: &str,
    at: LocalTime,
    claims: &impl CopyClaims,
    mut taken: impl AsyncFnMut(&str) -> Result<bool, E>,
) -> Result<String, E> {
    for candidate in conflict_copy_names(path, at) {
        if claims.claimed(&candidate) {
            continue;
        }
        // Parallel preparations can finish the same existence check before
        // either writes its file. Check and claim together after the await.
        if taken(&candidate).await? || claims.claimed(&candidate) {
            continue;
        }
        claims.claim(candidate.clone());
        return Ok(candidate);
    }
    unreachable!("conflict copy candidates are unbounded")
}

impl FileRules {
    pub fn includes(&self, path: &str, dir: &str) -> bool {
        let path = normalize(path);
        classify(path, dir) == PathClass::Normal && self.includes_normal(path)
    }

    pub fn matches_excluded_pattern(&self, path: &str) -> bool {
        self.excluded_patterns
            .iter()
            .any(|pattern| super::matches_pattern(path, pattern))
    }

    pub fn max_file_size_bytes(&self) -> Option<u64> {
        self.max_file_size_mb
            .filter(|mb| mb.is_finite() && *mb > 0.0)
            .map(|mb| (mb * 1024.0 * 1024.0).floor() as u64)
    }

    pub fn exceeds_max_file_size(&self, size_bytes: u64) -> bool {
        self.max_file_size_bytes()
            .is_some_and(|limit| size_bytes > limit)
    }

    pub(super) fn allows_hidden(&self, path: &str) -> bool {
        !hidden(path) || under(path, &self.included_hidden_folders)
    }

    pub(super) fn includes_normal(&self, path: &str) -> bool {
        if path.is_empty()
            || conflict_parts(basename(path)).is_some()
            || under(path, &self.excluded_folders)
            || self.matches_excluded_pattern(path)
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
