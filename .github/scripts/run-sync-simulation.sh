#!/usr/bin/env bash
set -euo pipefail

max_seed=4294967295
window=10000

case "$GITHUB_EVENT_NAME" in
  schedule)
    # GitHub keeps the run number on retries. Wrap at the last complete window.
    first=$((1 + (GITHUB_RUN_NUMBER - 1) % (max_seed / window) * window))
    # A single seed owns a fresh SQLite database, including on retries.
    shard=${SHARD:-0}
    shards=${SHARDS:-1}
    if ! [[ $shard =~ ^[0-3]$ && $shards =~ ^[14]$ ]] || ((shard >= shards)); then
      echo "Invalid simulation shard." >&2
      exit 2
    fi
    count=$((window / shards))
    first=$((first + shard * count))
    ;;
  workflow_dispatch)
    first=${FIRST_SEED:-}
    count=${SEED_COUNT:-}
    # Validate decimal inputs before using them in Bash arithmetic.
    if ! [[ $first =~ ^[1-9][0-9]{0,9}$ && $count =~ ^[1-9][0-9]{0,4}$ ]] ||
       (( count > window || first + count - 1 > max_seed )); then
      echo "Choose 1..$window seeds within 1..$max_seed using positive decimal integers." >&2
      exit 2
    fi
    ;;
  push|pull_request)
    first=1
    count=32
    ;;
  *) echo "Unexpected event: $GITHUB_EVENT_NAME" >&2; exit 2 ;;
esac

last=$((first + count - 1))
command=(cargo run --locked --profile simulation -p sync-simulation-runner --)
{
  echo "### V3 sync simulation"
  echo
  echo "Commit \`$GITHUB_SHA\` | seeds $first..$last"
  echo
  echo "\`${command[*]} $first $count\`"
} | tee -a "$GITHUB_STEP_SUMMARY"

"${command[@]}" "$first" "$count"
