//! Stored preferences may be incomplete. Only actual booleans override defaults.
//! Keep this tolerant input path separate from the strict runtime snapshot.
use super::{ConfigRules, FileRules, normalize_folders, normalize_patterns, prune};
use std::{cmp::Ordering, convert::Infallible};

pub fn normalize_max_file_size_mb(value: Option<f64>) -> Option<f64> {
    value.filter(|mb| mb.is_finite() && *mb > 0.0)
}

impl FileRules {
    pub fn from_settings<E>(
        mut flag: impl FnMut(&str) -> Result<Option<bool>, E>,
        excluded: &[String],
        hidden: &[String],
        excluded_patterns: &[String],
        max_file_size_mb: Option<f64>,
        config_dir: &str,
        mut compare: impl FnMut(&str, &str) -> Ordering,
    ) -> Result<Self, E> {
        let mut folders = |entries: &[String], hidden, dir: &str| {
            let mut paths = normalize_folders(entries, hidden, dir);
            paths.sort_by(|a, b| compare(a, b));
            prune(paths)
        };
        Ok(Self {
            include_images: flag("includeImages")?.unwrap_or(true),
            include_audio: flag("includeAudio")?.unwrap_or(true),
            include_videos: flag("includeVideos")?.unwrap_or(true),
            include_pdf: flag("includePdf")?.unwrap_or(true),
            include_other_files: flag("includeOtherFiles")?.unwrap_or(false),
            excluded_folders: folders(excluded, false, ""),
            included_hidden_folders: folders(hidden, true, config_dir),
            excluded_patterns: normalize_patterns(excluded_patterns),
            max_file_size_mb: normalize_max_file_size_mb(max_file_size_mb),
        })
    }
}
impl ConfigRules {
    pub fn from_settings<E>(
        mut flag: impl FnMut(&str) -> Result<Option<bool>, E>,
    ) -> Result<Self, E> {
        Ok(Self {
            enabled: flag("enabled")?.unwrap_or(false),
            main_settings: flag("mainSettings")?.unwrap_or(true),
            appearance: flag("appearance")?.unwrap_or(true),
            themes_and_snippets: flag("themesAndSnippets")?.unwrap_or(true),
            hotkeys: flag("hotkeys")?.unwrap_or(true),
            core_plugin_list: flag("corePluginList")?.unwrap_or(true),
            core_plugin_data: flag("corePluginData")?.unwrap_or(true),
            community_plugin_list: flag("communityPluginList")?.unwrap_or(false),
            community_plugin_files: flag("communityPluginFiles")?.unwrap_or(false),
            community_plugin_data: flag("communityPluginData")?.unwrap_or(false),
        })
    }
}

fn missing(_: &str) -> Result<Option<bool>, Infallible> {
    Ok(None)
}
impl Default for FileRules {
    fn default() -> Self {
        Self::from_settings(missing, &[], &[], &[], None, "", str::cmp).unwrap()
    }
}
impl Default for ConfigRules {
    fn default() -> Self {
        Self::from_settings(missing).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn stored_flags_override_only_the_selected_defaults() {
        let settings = json!({"includeImages":false,"includeAudio":"false","includeOtherFiles":true,"enabled":true,"communityPluginData":1});
        let flag = |key: &str| Ok::<_, Infallible>(settings[key].as_bool());
        assert_eq!(
            FileRules::from_settings(flag, &[], &[], &[], None, "", str::cmp).unwrap(),
            FileRules {
                include_images: false,
                include_other_files: true,
                ..Default::default()
            }
        );
        assert_eq!(
            ConfigRules::from_settings(flag).unwrap(),
            ConfigRules {
                enabled: true,
                ..Default::default()
            }
        );
    }
    #[test]
    fn folders_follow_host_order_and_exclude_managed_configuration() {
        let excluded = ["Z/child".into(), " A ".into(), "Z".into(), "Z".into()];
        let hidden = [".settings".into(), ".assets".into(), "visible".into()];
        let rules = FileRules::from_settings(
            missing,
            &excluded,
            &hidden,
            &[],
            None,
            ".settings",
            |a, b| a.len().cmp(&b.len()).then_with(|| b.cmp(a)),
        )
        .unwrap();
        assert_eq!(rules.excluded_folders, ["Z", "A"]);
        assert_eq!(rules.included_hidden_folders, [".assets"]);
    }

    #[test]
    fn patterns_and_size_cap_normalize_and_default_safely() {
        let patterns = [
            " *.tmp ".into(),
            "exports/**".into(),
            "*.tmp".into(),
            "invalid\\path".into(),
            "".into(),
            "/drafts/".into(),
        ];
        let rules = FileRules::from_settings(
            missing,
            &[],
            &[],
            &patterns,
            Some(25.0),
            "",
            str::cmp,
        )
        .unwrap();
        assert_eq!(rules.excluded_patterns, ["*.tmp", "exports/**", "drafts/**"]);
        assert_eq!(rules.max_file_size_mb, Some(25.0));

        for invalid in [None, Some(0.0), Some(-5.0), Some(f64::NAN), Some(f64::INFINITY)] {
            let migrated =
                FileRules::from_settings(missing, &[], &[], &[], invalid, "", str::cmp).unwrap();
            assert_eq!(migrated.max_file_size_mb, None);
            assert!(migrated.excluded_patterns.is_empty());
        }
    }

    #[test]
    fn legacy_json_deserializes_with_empty_patterns_and_unlimited_size() {
        let legacy: FileRules = serde_json::from_value(json!({
            "includeImages": true,
            "includeAudio": false,
            "includeVideos": true,
            "includePdf": true,
            "includeOtherFiles": false,
            "excludedFolders": ["Archive"],
            "includedHiddenFolders": []
        }))
        .unwrap();
        assert_eq!(legacy.excluded_folders, ["Archive"]);
        assert!(legacy.excluded_patterns.is_empty());
        assert_eq!(legacy.max_file_size_mb, None);
    }
}
