#!/usr/bin/env bash
set -euo pipefail

# Keep scanner configs and installed dependencies out of the release tree.
cd "${RUNNER_TEMP:?}"
cp -R obsidian-source obsidian-review
cp obsidian-assets/{main.js,manifest.json,styles.css} obsidian-review/
cd obsidian-review
[[ -s main.js && -s styles.css ]]

# Enable type-aware lint in this monorepo. Generated glue is already scanned
# inside main.js. Keep its declarations for TypeScript project resolution.
echo '{"extends":"./tsconfig.base.json"}' > tsconfig.json
rm packages/sync-runtime/src/wasm/bindings.js packages/vault-crypto/src/wasm/vault-bindings.js

# The pinned scanner hardcodes npm install and npx --prefix for its own tools.
# Use pnpm and resolve only the binaries installed in its temporary directory.
bin="$RUNNER_TEMP/scanner-bin"
mkdir "$bin"
cat > "$bin/npm" <<'SH'
#!/bin/sh
[ "$*" = install ] || exit 1
exec pnpm install --ignore-scripts --no-frozen-lockfile --config.node-linker=hoisted
SH
cat > "$bin/npx" <<'SH'
#!/bin/sh
[ "$1" = --prefix ] || exit 1
tool="$2/node_modules/.bin/$3"
shift 3
exec "$tool" "$@"
SH
chmod +x "$bin/npm" "$bin/npx"

# The action exits successfully even if a scanner could not run.
summary="$RUNNER_TEMP/obsidian-review.md"
: > "$summary"
trap 'cat "$summary" >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"' EXIT
env PATH="$bin:$PATH" GITHUB_WORKSPACE="$PWD" GITHUB_STEP_SUMMARY="$summary" \
  INPUT_TYPE=plugin INPUT_MODE=pr INPUT_BUILD=false INPUT_LINT=true \
  INPUT_SCANNER-LINT=true INPUT_STRICT=true node "$RUNNER_TEMP/obsidian-workflows.mjs"
if ! grep -qF '**Inconclusive:** 0' "$summary"; then
  echo "::error::Obsidian could not complete the release checks." >&2
  exit 1
fi
