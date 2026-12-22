// Runs at the root of the exported workspace, including on the Obsidian builder.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";

const { apiBaseUrl } = JSON.parse(readFileSync("release-source.json", "utf8"));
// The export includes the Wasm modules so reviewers can build with Bun and pnpm without Rust.
execFileSync("pnpm", ["-C", "apps/obsidian-plugin", "build:bundle"], {
  stdio: "inherit",
  env: { ...process.env, API_BASE_URL: apiBaseUrl, OBSIDIAN_PLUGIN_DIR: "" },
});

for (const file of ["main.js", "manifest.json", "styles.css"]) {
  copyFileSync(`apps/obsidian-plugin/dist/${file}`, file);
}
