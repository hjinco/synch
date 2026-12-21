# Synch 0.8.4

Released 2026-12-21.

## Changed

- [`64e9707`](https://github.com/hjinco/synch/commit/64e97074f5a07eeb5bf7a1356c90568e9bd098ff) - Synch now adjusts how many files it reads, processes, and transfers at once based on device and network performance.
- [`64e9707`](https://github.com/hjinco/synch/commit/64e97074f5a07eeb5bf7a1356c90568e9bd098ff) - Raised the mobile sync memory budget ceiling from 128 MiB to 256 MiB. Synch still uses at most 10% of reported RAM for this budget. If the device does not report its RAM, the budget defaults to 256 MiB.
