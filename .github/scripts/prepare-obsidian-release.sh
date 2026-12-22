#!/usr/bin/env bash
# Run in a disposable, full checkout of the workflow dispatch commit.
set -euo pipefail

: "${GITHUB_SHA:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"
[[ $GITHUB_REF == refs/heads/main && $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || {
  echo "Dispatch the release from main." >&2
  exit 1
}

plugin=apps/obsidian-plugin
branch=release/obsidian
previous=$(git rev-parse "refs/remotes/origin/$branch")
version=$(bun --no-env-file "$plugin/scripts/bump-release-version.mjs" "$1" --print)
tag="refs/tags/$version"
notes="$plugin/release-notes/latest.md"
source="$RUNNER_TEMP/obsidian-source"
assets="$RUNNER_TEMP/obsidian-assets"

retry=false
if git show-ref --verify --quiet "$tag"; then
  retry=true
  # A previous attempt pushed all three refs together. Resume only that run.
  release=$(git rev-parse "$tag^{commit}")
  recorded=$(git show "$release:release-source.json")
  metadata=$(jq -er .commit <<< "$recorded")
  [[ $(git rev-parse "$metadata^") == "$GITHUB_SHA" &&
     $(git log -1 --format='%(trailers:key=Release-Run,valueonly)' "$release") == "$GITHUB_RUN_ID" ]] || {
    echo "Tag $version already belongs to another release." >&2
    exit 1
  }
  git merge-base --is-ancestor "$metadata" refs/remotes/origin/main
  git merge-base --is-ancestor "$release" "$previous"
  git switch --detach "$metadata"
  export API_BASE_URL
  API_BASE_URL=$(jq -er .apiBaseUrl <<< "$recorded")
else
  : "${API_BASE_URL:?Set OBSIDIAN_PLUGIN_API_BASE_URL before releasing}"
  [[ $(git rev-parse refs/remotes/origin/main) == "$GITHUB_SHA" ]] || {
    echo "main advanced. Dispatch a new run from its current tip." >&2
    exit 1
  }

  # The initial preview snapshot predates the release workflow and has no run ID.
  previous_run=$(git log -1 --format='%(trailers:key=Release-Run,valueonly)' "$previous")
  if [[ -n $previous_run ]]; then
    previous_version=$(git show "$previous:manifest.json" | jq -er .version)
    if [[ $(git rev-parse --verify "refs/tags/$previous_version^{commit}") != "$previous" ]]; then
      echo "Tag $previous_version is missing or no longer matches $branch." >&2
      exit 1
    fi
    if ! draft=$(gh release view "$previous_version" --json isDraft --jq .isDraft) || [[ $draft != false ]]; then
      echo "Cannot confirm publication of $previous_version. Check GitHub and resume the previous run if needed:" >&2
      echo "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$previous_run" >&2
      exit 1
    fi
  fi

  bun --no-env-file "$plugin/scripts/bump-release-version.mjs" "$1"
  bun --no-env-file "$plugin/scripts/sync-release-metadata.mjs"
  bun --no-env-file "$plugin/scripts/prepare-release-notes.mjs" "$version"
  cp "$plugin/dist/release-notes.md" "$notes"
  bun --no-env-file "$plugin/scripts/reset-release-notes.mjs"
  git add manifest.json versions.json "$plugin"/{package,manifest,versions}.json \
    "$plugin/release-notes/next.md" "$notes"
  git commit -m "chore: release obsidian plugin $version"
  metadata=$(git rev-parse HEAD)
fi

unset GITHUB_TOKEN
bun --no-env-file scripts/obsidian-release/export.mjs --check --artifacts "$assets" "$source"

if [[ ${SKIP_OBSIDIAN_REVIEW:-false} == true ]]; then
  echo "::warning::Skipping the official Obsidian review."
else
  bash .github/scripts/review-obsidian-release.sh
fi

# Build a tree from exactly the exported files, including deletions since the last release.
tree=$(
  export GIT_INDEX_FILE="$RUNNER_TEMP/obsidian.index"
  git read-tree --empty
  git -C "$source" --git-dir="$(git rev-parse --absolute-git-dir)" --work-tree="$source" add -f -- .
  git write-tree
)
digest=$(cd "$assets" && shasum -a 256 main.js manifest.json styles.css | shasum -a 256 | cut -d' ' -f1)

if [[ $retry == true ]]; then
  [[ $(git rev-parse "$release^{tree}") == "$tree" &&
     $(git log -1 --format='%(trailers:key=Artifact-Digest,valueonly)' "$release") == "$digest" ]] || {
    echo "The regenerated source or assets differ from tag $version. Refusing to publish." >&2
    exit 1
  }
else
  release=$(git commit-tree "$tree" -p "$previous" -m "Release Obsidian plugin $version" \
    -m "$(printf 'Source-Commit: %s\nRelease-Run: %s\nArtifact-Digest: %s' "$metadata" "$GITHUB_RUN_ID" "$digest")")
  git push --atomic origin "$metadata:refs/heads/main" "$release:refs/heads/$branch" "$release:$tag"
fi

repo="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"
{
  cat "$source/$notes"
  printf '\n[Plugin source](%s/tree/%s) · [Original commit](%s/commit/%s)\n' \
    "$repo" "$release" "$repo" "$metadata"
} > "$RUNNER_TEMP/obsidian-notes.md"

echo "version=$version" >> "$GITHUB_OUTPUT"
echo "commit=$release" >> "$GITHUB_OUTPUT"
echo "Release $version points to $release, built from main commit $metadata."
