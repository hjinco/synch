#!/usr/bin/env bash
# The workflow checks out the source SHA and builds its vault bindings first.
set -euo pipefail

branch_ref="refs/heads/$BRANCH"
git check-ref-format "$branch_ref"
git checkout --detach

while true; do
  pnpm -C apps/api build:vault-crypto
  git add -A -- apps/api/web/vendor
  if git diff --cached --quiet; then
    break
  fi

  parent=$(git rev-parse HEAD)
  git -c user.name='github-actions[bot]' \
      -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m 'Update generated vault crypto bundle'
  # The generated commit is a direct child of parent. Require that exact parent
  # so a deleted or rewound branch cannot be recreated by a delayed runner.
  if git push --force-with-lease="$branch_ref:$parent" origin "HEAD:$branch_ref"; then
    break
  fi

  # A concurrent push can include unrelated changes that never trigger API CI.
  # Rebuild from the new tip. Surface permission and branch-protection failures.
  git fetch origin "$branch_ref"
  tip=$(git rev-parse FETCH_HEAD)
  if [[ "$tip" == "$parent" ]] || ! git merge-base --is-ancestor "$parent" "$tip"; then
    exit 1
  fi
  git checkout --detach "$tip"
  pnpm install --frozen-lockfile --filter . --filter @synch/api...
  CARGO_INCREMENTAL=0 pnpm build:wasm:vault --cache=local:rw
done

echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"
