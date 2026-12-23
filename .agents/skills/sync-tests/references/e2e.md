# End-to-end sync

Use [real clients](../../../../tests/e2e/) when the risk depends on an OS watcher,
process shutdown, actual Obsidian event delivery or application restart.
Use the headless [integration suite](integration.md) for plugin lifecycle logic
that the test vault can reproduce.

- `pnpm test:e2e` runs the CLI suite only. Check persisted files and state after
  process restart when testing durability.
- For Obsidian, follow [platform setup](#obsidian-setup).
  Use `pnpm test:e2e:obsidian:desktop` or `pnpm test:e2e:obsidian:android` for
  settings. Use `pnpm test:e2e:obsidian:sync` for Desktop ↔ Android propagation.
  The cross-device test requires both environments.

Use disposable profiles, a temporary vault and a local server. Preserve the
development vault. For automatic propagation, wait for the receiving app to
show the expected change without triggering a manual sync. Check that renamed
or deleted paths disappear and compare attachment bytes after restart.
If a platform is unavailable, report the exact missing prerequisite and which
real-app guarantees remain unverified.

## Obsidian setup

Use Node 24. Run `pnpm test:e2e:obsidian` for all three checks.

- **Desktop** uses the Obsidian 1.15.1 executable in `/Applications/Obsidian.app`
  by default. Set `OBSIDIAN_EXECUTABLE` to the absolute path of another installation's
  binary. On Linux use `xvfb-run -a pnpm test:e2e:obsidian:desktop` without a display.
- **Android** needs a JDK, hardware virtualization and `ANDROID_HOME` pointing
  to an SDK with command-line tools under `cmdline-tools/latest`. Install
  `platform-tools`, `emulator` and `system-images;android-35;google_apis;arm64-v8a`
  with `sdkmanager` on Apple silicon. Use `x86_64` for Intel or AMD.
  Keep port 5582 free. The runner creates a temporary Pixel 6, downloads
  the official Obsidian 1.15.1 APK, verifies its SHA-256 and installs it.
  Set `OBSIDIAN_APK` to the absolute path of a local copy to skip downloading.
  File access is granted only in that emulator, which is removed after the run.

The manual [Obsidian E2E workflow](../../../../.github/workflows/obsidian-e2e.yml)
runs all three jobs independently. Local failure traces and screenshots are in
`tests/e2e/obsidian/.e2e/{desktop,android,sync}/results/`.
