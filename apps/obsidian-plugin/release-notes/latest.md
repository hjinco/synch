# Synch 0.8.5

Released 2026-12-21.

## Changed

- [`ad65bec`](https://github.com/hjinco/synch/commit/ad65bec29e14ac7b84f386c76c52cb0ca633059d) - Synch rechecks unchanged notes faster and reads the vault connection once when preparing a batch of new notes.
- [`e211781`](https://github.com/hjinco/synch/commit/e2117817ac5759dde4b85e713465795b9bdad32a) - Synch transfers small attachments in parallel batches and adjusts the number of requests as network conditions change.
- [`d58d82a`](https://github.com/hjinco/synch/commit/d58d82aabaa2070ca5c98266b1a002c19cb01945) - When syncing many notes, Synch checks paths and saves progress in fewer local database transactions.
- [`defd533`](https://github.com/hjinco/synch/commit/defd53321b45667df1f3012c1dbfb61c05aee797) - Moving or deleting many files syncs faster because Synch sends independent changes together.
- [`711406e`](https://github.com/hjinco/synch/commit/711406e32bd25fd088102c8341d8ae06530ff582) - First sync is faster for vaults with many small notes. On supported servers, Synch prepares the next notes while a batch uploads or downloads.
- [`2160743`](https://github.com/hjinco/synch/commit/2160743f3214ef3b08cdfaa1d4df308adcdf0ac5) - Synch checks new files in batches and saves progress during large downloads, so an interrupted first sync can resume without rechecking the whole vault.
- [`2160743`](https://github.com/hjinco/synch/commit/2160743f3214ef3b08cdfaa1d4df308adcdf0ac5) - Large attachments with consecutive identical blocks now need fewer downloads.
- [`4beb0e8`](https://github.com/hjinco/synch/commit/4beb0e808ca866185c79991c618ddb582845b50f) - Synch reuses file hashes from the local scan to prepare new small files for upload faster.
- [`dc18d69`](https://github.com/hjinco/synch/commit/dc18d69a42f399a12860f9e501ccd9c030ce82ea) - During a large sync, Synch gives recently saved notes priority as soon as it can safely upload them.

## Fixed

- [`570e1ad`](https://github.com/hjinco/synch/commit/570e1ad85124dc14746acde5eb31fbc216f88ede) - Large syncs on high-latency connections no longer slow down just because a new page of files enters the transfer queue.
