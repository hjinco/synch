#!/usr/bin/env bash
set -euo pipefail

max_seed=4294967295
window=10000
mode=ordinary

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
    # Split the existing nightly budget between ordinary editing and
    # saving or moving files while their transfer is still in flight.
    if (( shard % 2 )); then
      mode=race-edits
    fi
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
    case ${RACE_EDITS:-false} in
      true) mode=race-edits ;;
      false) ;;
      *) echo "Invalid race_edits input." >&2; exit 2 ;;
    esac
    ;;
  push|pull_request)
    first=1
    count=32
    ;;
  *) echo "Unexpected event: $GITHUB_EVENT_NAME" >&2; exit 2 ;;
esac

run_range() {
  local start=$1 size=$2 mode=$3
  local last=$((start + size - 1))
  local command=(cargo run --locked --profile simulation -p sync-simulation-explorer --)
  if [[ $mode == race-edits ]]; then
    command+=(--race-edits)
  fi
  if [[ $GITHUB_EVENT_NAME == schedule ]]; then
    command+=(--keep-going)
  fi
  {
    echo "### V3 sync simulation ($mode)"
    echo
    echo "Commit \`$GITHUB_SHA\` | seeds $start..$last"
    echo
    echo "\`${command[*]} $start $size\`"
  } | tee -a "$GITHUB_STEP_SUMMARY" || return $?

  "${command[@]}" "$start" "$size" | tee -a "$GITHUB_STEP_SUMMARY"
}

if [[ $GITHUB_EVENT_NAME == push || $GITHUB_EVENT_NAME == pull_request ]]; then
  status=0
  run_range "$first" "$count" ordinary || status=$?
  run_range "$first" "$count" race-edits || status=$?
  exit "$status"
fi

if [[ $GITHUB_EVENT_NAME != schedule ]]; then
  run_range "$first" "$count" "$mode"
  exit 0
fi

# Bound each worker's lifetime. Exit 3 means the runner finished every seed
# in the batch but found failures. All other errors stop this shard.
report_interruption() {
  local first=$1 last=$2 state seed current="" passed=none failed=""
  while read -r state seed; do
    [[ $seed =~ ^[1-9][0-9]{0,9}$ ]] || continue
    case $state in
      started) current=$seed ;;
      passed) passed=$seed ;;
      failed) failed+=" $seed" ;;
    esac
  done < "$SYNCH_SIMULATION_PROGRESS"
  echo "Last passing seed: $passed"
  if [[ -n $failed ]]; then echo "Failed seeds:$failed"; fi
  if [[ -n $current ]]; then
    echo "Last seed started: $current"
    first=$((current + 1))
  fi
  if (( first <= last )); then echo "Unrun seeds in batch: $first..$last"; fi
}

status=0
end=$((first + count))
export SYNCH_SIMULATION_PROGRESS
for ((start = first; start < end; start += size)); do
  size=$((end - start))
  if (( size > 250 )); then
    size=250
  fi
  SYNCH_SIMULATION_PROGRESS="${SYNCH_SIMULATION_OUTPUT:-$(dirname "$GITHUB_STEP_SUMMARY")}/$mode-$start.progress"
  : > "$SYNCH_SIMULATION_PROGRESS"
  if run_range "$start" "$size" "$mode"; then
    continue
  else
    code=$?
  fi
  if (( code == 3 )); then
    status=1
    continue
  fi
  {
    echo "Incomplete batch $start..$((start + size - 1)) (exit $code)."
    report_interruption "$start" "$((start + size - 1))"
    if (( start + size < end )); then
      echo "Unrun batches: $((start + size))..$((end - 1))"
    fi
  } | tee -a "$GITHUB_STEP_SUMMARY"
  exit "$code"
done
exit "$status"
