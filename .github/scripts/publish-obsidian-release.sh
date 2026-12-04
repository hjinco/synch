#!/usr/bin/env bash
set -euo pipefail

version=${1:?}
prerelease=${2:?}
expected=${3:?}
remote=$(git ls-remote --exit-code origin "refs/tags/$version" | cut -f1)
[[ $remote == "$expected" ]] || {
  echo "Tag $version no longer points to the verified source." >&2
  exit 1
}
assets="$RUNNER_TEMP/obsidian-assets"
notes="$RUNNER_TEMP/obsidian-notes.md"

# Keep partial uploads in a draft. A completed release is read-only on retries.
if ! draft=$(gh release view "$version" --json isDraft --jq .isDraft); then
  gh release create "$version" --verify-tag --draft --title "$version" \
    --notes-file "$notes" --prerelease="$prerelease"
  draft=true
fi

if [[ $draft == true ]]; then
  gh release upload "$version" "$assets"/{main.js,manifest.json,styles.css} --clobber
fi

download=$(mktemp -d)
trap 'rm -r "$download"' EXIT
gh release download "$version" --dir "$download"
diff -qr "$assets" "$download"
if [[ $draft == true ]]; then
  gh release edit "$version" --draft=false --prerelease="$prerelease" --notes-file "$notes"
fi
