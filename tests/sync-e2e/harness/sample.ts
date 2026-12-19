// Same two-block vector as sync-runtime's manifest tests.
export function sample() {
  let x = 0x13579bdf;
  return Uint8Array.from({ length: 4_764_300 }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 24;
  });
}
