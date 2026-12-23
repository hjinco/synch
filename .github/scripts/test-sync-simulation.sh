#!/usr/bin/env bash
# Exercise the event inputs and the exact Cargo arguments without a build.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
export PATH="$tmp:$PATH" GITHUB_STEP_SUMMARY="$tmp/summary" GITHUB_SHA=abc123
export CALLS="$tmp/calls"
cat > "$tmp/cargo" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ ${*:1:7} == 'run --locked --profile simulation -p sync-simulation-explorer --' ]]
shift 7
echo "$*" >> "$CALLS"
if [[ ${FAIL_ORDINARY:-} == true && $1 != --race-edits ]]; then exit 1; fi
if [[ $1 == --race-edits ]]; then shift; fi
if [[ $1 == --keep-going ]]; then shift; fi
[[ $# == 2 ]]
if [[ $1 == "${INTERRUPT_AT:-}" ]]; then
  printf 'started %d\npassed %d\nstarted %d\n' "$1" "$1" "$(($1 + 1))" > "$SYNCH_SIMULATION_PROGRESS"
  exit 137
fi
if [[ $1 == "${FAIL_AT:-}" ]]; then exit "${CARGO_STATUS:-3}"; fi
echo "Last passing seed: $(($1 + $2 - 1))"
MOCK
chmod +x "$tmp/cargo"

simulate() {
  : > "$CALLS"
  : > "$GITHUB_STEP_SUMMARY"
  GITHUB_EVENT_NAME=$1 GITHUB_RUN_NUMBER=$2 FIRST_SEED=${3:-} SEED_COUNT=${4:-} \
    bash .github/scripts/run-sync-simulation.sh > "$tmp/log" 2>&1
}

# Check all arguments and segment boundaries, including run-number wrap.
check_batches() {
  local first=$1 count=$2 flag=${3:-}
  local expected="$tmp/expected"
  : > "$expected"
  for ((i = 0; i < count; i += 250)); do
    echo "${flag}--keep-going $((first + i)) 250" >> "$expected"
  done
  diff -u "$expected" "$CALLS"
  grep -Fq "Last passing seed: $((first + count - 1))" "$GITHUB_STEP_SUMMARY"
}

simulate schedule 2
check_batches 10001 10000
grep -Fq 'abc123' "$GITHUB_STEP_SUMMARY"
grep -Fq 'sync-simulation-explorer -- --keep-going 10001 250' "$GITHUB_STEP_SUMMARY"
GITHUB_RUN_ATTEMPT=2 simulate schedule 2
check_batches 10001 10000
simulate schedule 429496
check_batches 4294950001 10000
simulate schedule 429497
check_batches 1 10000

for shard in 0 1 2 3; do
  SHARD=$shard SHARDS=4 simulate schedule 2
  flag=""
  if [[ $shard == 1 || $shard == 3 ]]; then
    flag="--race-edits "
  fi
  check_batches "$((10001 + 2500 * shard))" 2500 "$flag"
  GITHUB_RUN_ATTEMPT=2 SHARD=$shard SHARDS=4 simulate schedule 2
  check_batches "$((10001 + 2500 * shard))" 2500 "$flag"
done
code=0
SHARD=4 SHARDS=4 simulate schedule 1 || code=$?
[[ $code == 2 && ! -s $CALLS ]]

for event in push pull_request; do
  simulate "$event" 5
  [[ $(cat "$CALLS") == $'1 32\n--race-edits 1 32' ]]
  code=0
  FAIL_ORDINARY=true simulate "$event" 5 || code=$?
  [[ $code == 1 && $(wc -l < "$CALLS") -eq 2 ]]
done
simulate workflow_dispatch 8 4294967295 1
[[ $(cat "$CALLS") == "4294967295 1" ]]
simulate workflow_dispatch 9 42 501
[[ $(cat "$CALLS") == "42 501" ]]
RACE_EDITS=true simulate workflow_dispatch 9 42 501
[[ $(cat "$CALLS") == "--race-edits 42 501" ]]
grep -Fq 'sync-simulation-explorer -- --race-edits 42 501' "$GITHUB_STEP_SUMMARY"
RACE_EDITS=false simulate workflow_dispatch 9 42 501
[[ $(cat "$CALLS") == "42 501" ]]

reject() {
  local code=0
  simulate workflow_dispatch 3 "$1" "$2" || code=$?
  [[ $code == 2 && ! -s $CALLS ]]
}
reject 0 1
reject 1 0
reject 08 1
reject '' 1
reject 1 '2+3'
reject 1 10001
reject 4294967295 2
reject 9999999999999999999999 1
RACE_EDITS=--record reject 1 1

# A completed batch with failures cannot suppress the rest or turn green.
code=0
FAIL_AT=251 SHARD=0 SHARDS=4 simulate schedule 1 || code=$?
[[ $code == 1 ]]
check_batches 1 2500

# A worker or build failure must not be mistaken for a completed batch.
code=0
FAIL_AT=251 CARGO_STATUS=100 SHARD=0 SHARDS=4 simulate schedule 1 || code=$?
[[ $code == 100 && $(cat "$CALLS") == $'--keep-going 1 250\n--keep-going 251 250' ]]
grep -Fq "Incomplete batch 251..500" "$GITHUB_STEP_SUMMARY"
grep -Fq "Unrun batches: 501..2500" "$GITHUB_STEP_SUMMARY"
grep -Fq "Unrun seeds in batch: 251..500" "$GITHUB_STEP_SUMMARY"

code=0
INTERRUPT_AT=2501 SHARD=1 SHARDS=4 simulate schedule 1 || code=$?
[[ $code == 137 ]]
grep -Fq "Last passing seed: 2501" "$GITHUB_STEP_SUMMARY"
grep -Fq "Last seed started: 2502" "$GITHUB_STEP_SUMMARY"
grep -Fq "Unrun seeds in batch: 2503..2750" "$GITHUB_STEP_SUMMARY"
grep -Fq "Unrun batches: 2751..5000" "$GITHUB_STEP_SUMMARY"
