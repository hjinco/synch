#!/usr/bin/env bash
set -euo pipefail

# Only package outputs are portable. Native and adaptive builds live in target/.
jq -er '.tasks["vault-crypto#build", "sync-runtime-wasm#build", "sync-runtime-wasm#build:fixtures"]
  .outputs[] | select(startswith("$TURBO_ROOT$/packages/")) | ltrimstr("$TURBO_ROOT$/")' turbo.json |
  while IFS= read -r file; do
    [[ -s "$file" ]] || { echo "Missing Wasm output: $file" >&2; exit 1; }
    echo "$file"
  done
