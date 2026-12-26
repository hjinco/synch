#!/usr/bin/env bash
set -euo pipefail

# Only package outputs are portable. Native and adaptive builds live in target/.
jq -er --arg build "${1:-build:wasm}" --slurpfile root package.json '
  ($root[0].scripts[$build] | split(" ")[] | select(contains("#"))) as $task |
  .tasks[$task].outputs[] | select(startswith("$TURBO_ROOT$/packages/")) | ltrimstr("$TURBO_ROOT$/")' turbo.json |
  while IFS= read -r file; do
    [[ -s "$file" ]] || { echo "Missing Wasm output: $file" >&2; exit 1; }
    echo "$file"
  done
