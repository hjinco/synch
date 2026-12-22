#!/usr/bin/env bash
set -euo pipefail

# actionlint 1.7.12 predates GitHub's concurrency.queue option.
git ls-files -z --cached --others --exclude-standard -- '*/workflows/*.yml' '*/workflows/*.yaml' |
  xargs -0 actionlint -ignore 'unexpected key "queue" for "concurrency" section'
git ls-files -z --cached --others --exclude-standard -- '*.sh' | xargs -0 shellcheck

# actionlint checks callers, so expose composite steps as a workflow too.
for action in .github/actions/*/action.y*ml; do
  [[ $(yq '.runs.using' "$action") == composite ]] || continue
  yq '{
    "on": {"workflow_call": {"inputs": ((.inputs // {}) | with_entries(.value = {"type":"string"}))}},
    "jobs": {"check": {"runs-on":"ubuntu-latest", "steps":.runs.steps}}
  }' "$action" | actionlint -stdin-filename "$action" -
done
