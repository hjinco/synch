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
[[ ${*:1:7} == 'run --locked --profile simulation -p sync-simulation-runner --' ]]
shift 7
[[ $# == 2 || ( $# == 3 && $1 == --race-edits ) ]]
echo "$*" >> "$CALLS"
exit "${CARGO_STATUS:-0}"
MOCK
chmod +x "$tmp/cargo"

simulate() {
  : > "$CALLS"
  : > "$GITHUB_STEP_SUMMARY"
  GITHUB_EVENT_NAME=$1 GITHUB_RUN_NUMBER=$2 FIRST_SEED=${3:-} SEED_COUNT=${4:-} \
    bash .github/scripts/run-sync-simulation.sh > "$tmp/log" 2>&1
}

simulate schedule 2
[[ $(cat "$CALLS") == "10001 10000" ]]
grep -Fq 'abc123' "$GITHUB_STEP_SUMMARY"
grep -Fq 'sync-simulation-runner -- 10001 10000' "$GITHUB_STEP_SUMMARY"
GITHUB_RUN_ATTEMPT=2 simulate schedule 2
[[ $(cat "$CALLS") == "10001 10000" ]]
simulate schedule 429496
[[ $(cat "$CALLS") == "4294950001 10000" ]]
simulate schedule 429497
[[ $(cat "$CALLS") == "1 10000" ]]

for shard in 0 1 2 3; do
  SHARD=$shard SHARDS=4 simulate schedule 2
  expected="$((10001 + 2500 * shard)) 2500"
  if [[ $shard == 1 || $shard == 3 ]]; then
    expected="--race-edits $expected"
  fi
  [[ $(cat "$CALLS") == "$expected" ]]
  grep -Fq "sync-simulation-runner -- $expected" "$GITHUB_STEP_SUMMARY"
  GITHUB_RUN_ATTEMPT=2 SHARD=$shard SHARDS=4 simulate schedule 2
  [[ $(cat "$CALLS") == "$expected" ]]
done
code=0
SHARD=4 SHARDS=4 simulate schedule 1 || code=$?
[[ $code == 2 && ! -s $CALLS ]]

for event in push pull_request; do
  simulate "$event" 5
  [[ $(cat "$CALLS") == $'1 32\n--race-edits 1 32' ]]
  code=0
  CARGO_STATUS=1 simulate "$event" 5 || code=$?
  [[ $code == 1 && $(wc -l < "$CALLS") -eq 2 ]]
done
simulate workflow_dispatch 8 4294967295 1
[[ $(cat "$CALLS") == "4294967295 1" ]]
simulate workflow_dispatch 9 42 501
[[ $(cat "$CALLS") == "42 501" ]]
RACE_EDITS=true simulate workflow_dispatch 9 42 501
[[ $(cat "$CALLS") == "--race-edits 42 501" ]]
grep -Fq 'sync-simulation-runner -- --race-edits 42 501' "$GITHUB_STEP_SUMMARY"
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

code=0
CARGO_STATUS=100 simulate schedule 1 || code=$?
[[ $code == 100 && $(cat "$CALLS") == '1 10000' ]]
