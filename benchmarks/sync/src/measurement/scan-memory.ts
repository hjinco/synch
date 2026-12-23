import * as crypto from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncContentRuntime } from "@synch/sync-runtime/testing";

// Run one size per process so allocations from an earlier scan cannot affect the baseline.
const size = Number(process.argv[2]);
if (!Number.isSafeInteger(size) || size <= 0) {
  throw new Error("Supply a file size in bytes greater than zero.");
}
const directory = await fs.mkdtemp(join(tmpdir(), "synch-scan-"));
const path = join(directory, "attachment.bin");
const runtime = new SyncContentRuntime();
try {
  await fs.writeFile(path, new Uint8Array());
  await fs.truncate(path, size);
  const initial = process.memoryUsage();
  let buffers = initial.arrayBuffers;
  let rss = initial.rss;
  const sample = () => {
    const usage = process.memoryUsage();
    buffers = Math.max(buffers, usage.arrayBuffers);
    rss = Math.max(rss, usage.rss);
  };
  const timer = setInterval(sample, 1);
  const hash = await runtime
    .hashFile(size, () => fs.readFile(path))
    .finally(() => clearInterval(timer));
  sample();

  // Verify outside the measured interval using a separate filesystem stream.
  const check = crypto.createHash("sha256");
  for await (const part of createReadStream(path)) check.update(part);
  if (check.digest("hex") !== hash) throw new Error("File digest mismatch");
  console.log(
    JSON.stringify({
      size,
      verified: true,
      additionalArrayBuffers: buffers - initial.arrayBuffers,
      additionalRss: rss - initial.rss,
    }),
  );
} finally {
  await runtime.dispose();
  await fs.rm(directory, { recursive: true, force: true });
}
