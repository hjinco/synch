# Synch 0.8.1

Released 2026-12-20.

## Changed

- [`b6bff14`](https://github.com/hjinco/synch/commit/b6bff140eb9affb3397644b925f4de4f8f18bce1) - Synch no longer limits individual file sizes by plan. It retries previously blocked files when sync starts. Your vault’s storage quota still applies.

## Fixed

- [`01e843a`](https://github.com/hjinco/synch/commit/01e843af13219a4cbab0fae5c787a580a2a4b615) - Older plugins that omit their version now pause sync on that device instead of repeatedly reconnecting. After updating the plugin, turn sync back on in Synch settings.
