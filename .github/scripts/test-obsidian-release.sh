#!/usr/bin/env bash
# Exercise the same release scripts as Actions, with a local bare remote and a fake gh.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
unset GITHUB_TOKEN GH_TOKEN SKIP_OBSIDIAN_REVIEW
export GITHUB_REF=refs/heads/main GITHUB_RUN_ID=123 GITHUB_OUTPUT="$tmp/output"
export API_BASE_URL=https://api.synch.run
export GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=example/synch

git init -q --bare -b main "$tmp/remote"
git init -q -b main "$tmp/work"
git archive HEAD | tar -xf - -C "$tmp/work"
cd "$tmp/work"
git config user.name 'Release test'
git config user.email 'test@example.com'
git remote add origin "$tmp/remote"
plugin=apps/obsidian-plugin
printf '# Next release\n\n## Changed\n\n- Test release.\n' > "$plugin/release-notes/next.md"
git add -f .
git commit -qm fixture
export GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)
# Seed an independent snapshot history like the existing preview branch.
previous=$(git commit-tree "$(git rev-parse 'HEAD^{tree}')" -m preview)
git push -q origin HEAD:main "$previous:refs/heads/release/obsidian"
version=$(bun --no-env-file "$plugin/scripts/bump-release-version.mjs" patch --print)
prepare=.github/scripts/prepare-obsidian-release.sh
publish=.github/scripts/publish-obsidian-release.sh

# Simulate a fresh runner on each attempt.
attempt() {
  git switch -q --detach "$GITHUB_SHA"
  export RUNNER_TEMP="$tmp/$1"
  mkdir "$RUNNER_TEMP"
  # Exercise the review boundary without fetching external scanner dependencies.
  cat > "$RUNNER_TEMP/obsidian-workflows.mjs" <<'MOCK'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
const env = process.env;
assert.equal(env.GITHUB_TOKEN, undefined);
assert.equal(env.INPUT_MODE, "pr");
assert.equal(env.INPUT_BUILD, "false");
assert.equal(env.INPUT_STRICT, "true");
assert.equal(env["INPUT_SCANNER-LINT"], "true");
for (const file of ["main.js", "manifest.json", "styles.css"]) {
  assert.deepEqual(readFileSync(file), readFileSync("../obsidian-assets/" + file));
}
writeFileSync(env.GITHUB_STEP_SUMMARY, `**Overall:** Passed · **Errors:** 0 · **Warnings:** 1 · **Recommendations:** 0 · **Inconclusive:** 0
| bundle-inline-wasm | warning | failed | main.js | Embedded Wasm | — |
`);
MOCK
  local before commit
  before=$(git ls-remote origin)
  bash "$prepare" patch || return 1
  [[ $(git ls-remote origin) == "$before" ]] || return 1
  commit=$(sed -n 's/^commit=//p' "$GITHUB_OUTPUT" | tail -1)
  git clone -q --no-local "$tmp/remote" "$RUNNER_TEMP/publisher"
  (
    cd "$RUNNER_TEMP/publisher"
    git switch -q --detach "$GITHUB_SHA"
    push=.github/scripts/push-obsidian-release.sh
    if [[ $1 == first ]]; then
      cp "$RUNNER_TEMP/obsidian-assets/main.js" "$tmp/original.js"
      echo changed >> "$RUNNER_TEMP/obsidian-assets/main.js"
      if bash "$push" "$commit"; then exit 1; fi
      mv "$tmp/original.js" "$RUNNER_TEMP/obsidian-assets/main.js"
      if GITHUB_RUN_ID=456 bash "$push" "$commit"; then exit 1; fi
      [[ $(git ls-remote origin) == "$before" ]]
    fi
    bash "$push" "$commit"
    # Retry just the publishing job with the same verified artifact.
    git fetch -q origin --tags
    bash "$push" "$commit"
    cmp "$RUNNER_TEMP/release-source.json" "$RUNNER_TEMP/obsidian-source/release-source.json"
  )
  git fetch -q origin --tags
}

export FAKE_RELEASE="$tmp/github/$version"
mkdir "$tmp/bin"
export PATH="$tmp/bin:$PATH"
cat > "$tmp/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == release && $3 == "${FAKE_RELEASE##*/}" ]]
case "$2" in
  view) [[ -f "$FAKE_RELEASE/draft" ]] && cat "$FAKE_RELEASE/draft" ;;
  create)
    mkdir -p "$FAKE_RELEASE/assets"
    echo true > "$FAKE_RELEASE/draft" ;;
  upload)
    [[ $(cat "$FAKE_RELEASE/draft") == true ]]
    cp "$4" "$FAKE_RELEASE/assets/"
    if [[ -n ${INTERRUPT_UPLOAD:-} ]]; then exit 1; fi
    cp "$5" "$6" "$FAKE_RELEASE/assets/" ;;
  download)
    cp "$FAKE_RELEASE/assets/"* "$5/"
    if [[ -n ${CORRUPT_DOWNLOAD:-} ]]; then echo changed >> "$5/main.js"; fi ;;
  edit)
    [[ $(cat "$FAKE_RELEASE/draft") == true && $4 == --draft=false ]]
    echo false > "$FAKE_RELEASE/draft" ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$tmp/bin/gh"

attempt first
[[ -s "$RUNNER_TEMP/obsidian-review.md" ]]
git fetch -q origin --tags
release=$(git rev-parse "refs/tags/$version")
metadata=$(git rev-parse origin/main)
[[ $(git rev-parse origin/release/obsidian) == "$release" ]]
[[ $(git rev-parse "$release^") == "$previous" ]]
[[ $(git rev-parse "$metadata^") == "$GITHUB_SHA" ]]
[[ $(git show "$release:release-source.json" | jq -r .commit) == "$metadata" ]]
[[ $(git show "$release:manifest.json" | jq -r .version) == "$version" ]]
grep -q 'Test release' <<< "$(git show "$metadata:$plugin/release-notes/latest.md")"
mkdir "$tmp/tag"
git archive "$release" | tar -xf - -C "$tmp/tag"
diff -qr "$RUNNER_TEMP/obsidian-source" "$tmp/tag"
[[ ! -e "$tmp/tag/apps/api" && ! -e "$tmp/tag/apps/cli" ]]
# The review builder has Bun and pnpm, but may have no Rust toolchain.
(
  cd "$tmp/tag"
  mkdir "$tmp/no-rust"
  for tool in rustc cargo rustup wasm-bindgen; do
    printf '#!/bin/sh\necho "Unexpected build dependency: %s" >&2\nexit 1\n' "$tool" > "$tmp/no-rust/$tool"
    chmod +x "$tmp/no-rust/$tool"
  done
  export PATH="$tmp/no-rust:$PATH"
  pnpm install --frozen-lockfile
  pnpm build
  for file in main.js manifest.json styles.css; do
    cmp "$file" "$RUNNER_TEMP/obsidian-assets/$file"
  done
)
grep -qx "version=$version" "$GITHUB_OUTPUT"
grep -qx "commit=$release" "$GITHUB_OUTPUT"
grep -q "/tree/$release" "$RUNNER_TEMP/obsidian-notes.md"
grep -q "/commit/$metadata" "$RUNNER_TEMP/obsidian-notes.md"

# Give the next dispatch valid notes so only the publication check can block it.
git switch -q --detach "$metadata"
printf '# Next release\n\n- Another change.\n' > "$plugin/release-notes/next.md"
git commit -qam "Prepare the next release"
git push -q origin HEAD:main
next_sha=$(git rev-parse HEAD)
refs=$(git ls-remote origin)

expect_blocked() (
  export GITHUB_SHA="$next_sha" GITHUB_RUN_ID=456
  if attempt "$1" > "$tmp/blocked.log" 2>&1; then
    echo "Started another release while $version was unpublished" >&2
    exit 1
  fi
  grep -q "Cannot confirm publication of $version" "$tmp/blocked.log"
  grep -q "/actions/runs/123" "$tmp/blocked.log"
  [[ $(git rev-parse HEAD) == "$next_sha" && -z $(git status --porcelain) ]]
  [[ $(git ls-remote origin) == "$refs" ]]
)

# A failure before draft creation or during upload must block a new dispatch.
expect_blocked missing
export RUNNER_TEMP="$tmp/first"
if INTERRUPT_UPLOAD=1 bash "$publish" "$version" true "$release"; then exit 1; fi
[[ $(cat "$FAKE_RELEASE/draft") == true ]]
expect_blocked draft

# The original run can still recover even though main advanced.
API_BASE_URL=https://changed.example.org attempt retry
diff -qr "$tmp/first/obsidian-assets" "$tmp/retry/obsidian-assets"
cmp "$tmp/first/obsidian-notes.md" "$tmp/retry/obsidian-notes.md"
if GITHUB_RUN_ID=456 attempt conflict; then
  echo "Unexpectedly reused another run's tag" >&2
  exit 1
fi
[[ $(git ls-remote origin) == "$refs" ]]

export RUNNER_TEMP="$tmp/retry"
if CORRUPT_DOWNLOAD=1 bash "$publish" "$version" true "$release"; then exit 1; fi
[[ $(cat "$FAKE_RELEASE/draft") == true ]]
bash "$publish" "$version" true "$release"
[[ $(cat "$FAKE_RELEASE/draft") == false ]]
bash "$publish" "$version" true "$release"

# A published prerelease also counts as complete.
SKIP_OBSIDIAN_REVIEW=true GITHUB_SHA="$next_sha" GITHUB_RUN_ID=456 attempt next
[[ ! -e "$RUNNER_TEMP/obsidian-review.md" ]]
[[ $(git rev-parse origin/main^) == "$next_sha" ]]
[[ $(git rev-parse origin/release/obsidian^) == "$release" ]]
echo "Obsidian release rehearsal passed."
