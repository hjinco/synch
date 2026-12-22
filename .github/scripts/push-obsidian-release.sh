#!/usr/bin/env bash
# The commit ID comes from the verification job, independently of the artifact.
set -euo pipefail
release=${1:?}
[[ $release =~ ^[0-9a-f]{40}$ && $GITHUB_REF == refs/heads/main && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
git bundle unbundle "$RUNNER_TEMP/verified.bundle" > /dev/null
git show "$release:release-source.json" > "$RUNNER_TEMP/release-source.json"
metadata=$(jq -er .commit "$RUNNER_TEMP/release-source.json")
version=$(git show "$release:manifest.json" | jq -er .version)
tag="refs/tags/$version"
branch=release/obsidian
assets="$RUNNER_TEMP/obsidian-assets"
digest=$(cd "$assets" && shasum -a 256 main.js manifest.json styles.css | shasum -a 256 | cut -d' ' -f1)
[[ $(git rev-parse "$metadata^") == "$GITHUB_SHA" &&
   $(git log -1 --format='%(trailers:key=Release-Run,valueonly)' "$release") == "$GITHUB_RUN_ID" &&
   $(git log -1 --format='%(trailers:key=Artifact-Digest,valueonly)' "$release") == "$digest" ]] || {
  echo "Verified release does not match this run or its assets." >&2
  exit 1
}

if git show-ref --verify --quiet "$tag"; then
  # A failed publication may be retried after the atomic push, even if main advanced.
  [[ $(git rev-parse "$tag") == "$release" ]]
  git merge-base --is-ancestor "$metadata" refs/remotes/origin/main
  git merge-base --is-ancestor "$release" "refs/remotes/origin/$branch"
else
  [[ $(git rev-parse refs/remotes/origin/main) == "$GITHUB_SHA" &&
     $(git rev-parse "refs/remotes/origin/$branch") == "$(git rev-parse "$release^")" ]] || {
    echo "Release branches changed during verification. Dispatch a new run." >&2
    exit 1
  }
  git push --atomic origin "$metadata:refs/heads/main" "$release:refs/heads/$branch" "$release:$tag"
fi

repo="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"
{
  git show "$release:apps/obsidian-plugin/release-notes/latest.md"
  printf '\n[Plugin source](%s/tree/%s) · [Original commit](%s/commit/%s)\n' \
    "$repo" "$release" "$repo" "$metadata"
} > "$RUNNER_TEMP/obsidian-notes.md"

echo "version=$version" >> "$GITHUB_OUTPUT"
echo "Release $version points to $release, built from main commit $metadata."
