use super::{PathClass, classify, normalize};
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigRules {
    pub enabled: bool,
    pub main_settings: bool,
    pub appearance: bool,
    pub themes_and_snippets: bool,
    pub hotkeys: bool,
    pub core_plugin_list: bool,
    pub core_plugin_data: bool,
    pub community_plugin_list: bool,
    pub community_plugin_files: bool,
    pub community_plugin_data: bool,
}

fn relative<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    let dir = normalize(dir);
    if dir.is_empty() {
        return None;
    }
    normalize(path).strip_prefix(dir)?.strip_prefix('/')
}

fn denied_relative(path: &str) -> bool {
    matches!(path, "workspace.json" | "workspace-mobile.json")
        || path.starts_with("plugins/synch/")
        || path.contains(".sync-conflict-")
}

pub fn denied(path: &str, dir: &str) -> bool {
    relative(path, dir).is_some_and(denied_relative)
}

impl ConfigRules {
    pub fn includes(&self, path: &str, dir: &str) -> bool {
        let Some(rel) = relative(path, dir) else {
            return false;
        };
        if !self.enabled
            || denied_relative(rel)
            || classify(path, "") == PathClass::ReservedNeverSync
        {
            return false;
        }
        match rel {
            "app.json" => self.main_settings,
            "appearance.json" => self.appearance,
            "hotkeys.json" => self.hotkeys,
            "core-plugins.json" | "core-plugins-migration.json" => self.core_plugin_list,
            "community-plugins.json" => self.community_plugin_list,
            root if !root.contains('/') => self.core_plugin_data && root.ends_with(".json"),
            sub if sub.starts_with("themes/") || sub.starts_with("snippets/") => {
                self.themes_and_snippets
            }
            _ => {
                let Some((_, file)) = rel.strip_prefix("plugins/").and_then(|p| p.split_once('/'))
                else {
                    return false;
                };
                match file {
                    "data.json" => self.community_plugin_data,
                    "manifest.json" | "main.js" | "styles.css" => self.community_plugin_files,
                    _ => false,
                }
            }
        }
    }

    pub fn includes_folder(&self, path: &str, dir: &str) -> bool {
        let Some(rel) = relative(path, dir) else {
            return false;
        };
        if !self.enabled
            || denied_relative(rel)
            || classify(path, "") == PathClass::ReservedNeverSync
        {
            return false;
        }
        match rel {
            "themes" | "snippets" => self.themes_and_snippets,
            sub if sub.starts_with("themes/") || sub.starts_with("snippets/") => {
                self.themes_and_snippets
            }
            "plugins" => self.community_plugin_files || self.community_plugin_data,
            _ => match rel.strip_prefix("plugins/") {
                Some(id) if !id.is_empty() && !id.contains('/') && id != "synch" => {
                    self.community_plugin_files || self.community_plugin_data
                }
                _ => false,
            },
        }
    }
}
