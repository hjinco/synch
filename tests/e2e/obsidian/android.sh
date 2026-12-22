#!/usr/bin/env bash
set -euo pipefail

# Create an empty AVD, never reuse a developer's phone or emulator.
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK directory}"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
case "$(uname -m)" in
  arm64|aarch64) abi=arm64-v8a ;;
  x86_64) abi=x86_64 ;;
  *) echo "Unsupported emulator architecture" >&2; exit 1 ;;
esac

export ANDROID_SERIAL=emulator-5582
device_listed() {
  adb devices | grep -q "^${ANDROID_SERIAL}[[:space:]]"
}
if device_listed; then
  echo "$ANDROID_SERIAL is in use. The test needs port 5582." >&2
  exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/synch-android.XXXXXXXX")
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
    # adb can keep an offline entry briefly after the emulator exits. The
    # next suite must see a free serial before it starts its own fresh AVD.
    for ((i=0; i<50; i++)); do
      if ! device_listed; then break; fi
      sleep 0.2
    done
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

apk=${OBSIDIAN_APK:-$work/Obsidian.apk}
if [[ -z "${OBSIDIAN_APK:-}" ]]; then
  curl --fail --silent --show-error --location --retry 2 \
    https://github.com/obsidianmd/obsidian-releases/releases/download/v1.15.1/Obsidian-1.15.1.apk -o "$apk"
fi
echo "577cd2e1289c00a6c11b230b7bc562029a116382cb2b9dea2a24b5bb7495836e  $apk" | shasum -a 256 -c -

export ANDROID_AVD_HOME="$work/avd"
mkdir "$ANDROID_AVD_HOME"
name="Synch${work##*.}"
image="system-images;android-35;google_apis;$abi"
echo "Booting a disposable Pixel 6 with $image"
if ! avdmanager create avd -n "$name" -k "$image" -d pixel_6 <<<no >"$work/create.log" 2>&1; then
  cat "$work/create.log" >&2
  exit 1
fi
emulator "@$name" -port 5582 -no-window -no-snapshot -no-audio -gpu swiftshader_indirect >"$work/emulator.log" 2>&1 &
pid=$!
for ((i=0; i<180; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then
    tail -40 "$work/emulator.log" >&2
    exit 1
  fi
  if [[ "$(adb shell getprop sys.boot_completed 2>/dev/null)" == 1 ]]; then break; fi
  sleep 1
done
# Verify ownership before installing the app or granting access to device storage.
if [[ "$(adb shell getprop ro.boot.qemu.avd_name)" != "$name" || "$(adb shell getprop sys.boot_completed)" != 1 ]]; then
  echo "The temporary emulator did not boot on port 5582." >&2
  exit 1
fi
adb install "$apk"
adb shell cmd appops set --uid md.obsidian MANAGE_EXTERNAL_STORAGE allow
export SYNCH_ANDROID_TEMP="$work"
if [[ ${1:-} == sync ]]; then
  pnpm exec bun --no-env-file e2e/obsidian/run-sync.mjs
else
  pnpm exec e2e run --config e2e/obsidian/android.config.ts
fi
