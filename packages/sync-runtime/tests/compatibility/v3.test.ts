import { decodeBase64 } from "@synch/vault-crypto";
import { expect, it } from "bun:test";
import { webCryptoHost } from "../../src/crypto/web-crypto";
import { SyncCipher, partitionV3 } from "../wasm/crypto-fixtures.js";
import vectors from "../fixtures/v3.json";

it("reproduces v3 revision, block, manifest and page vectors through WebCrypto", async () => {
  let nonce = 0;
  const cipher = new SyncCipher(
    {
      ...webCryptoHost,
      random: (n) => new Uint8Array(n).fill(++nonce),
    },
    decodeBase64(vectors.vaultKeyBase64),
  );
  try {
    expect(JSON.parse(await cipher.v3Vectors())).toEqual(vectors.expected);
    expect(nonce).toBe(7);
  } finally {
    cipher.free();
  }
});

it("matches the native FastCDC v1 cuts on fragmented Wasm input", () => {
  const input = new Uint8Array(24 * 1024 * 1024 + 37);
  let state = 0x13579bdf;
  for (let i = 0; i < input.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    input[i] = state >>> 24;
  }
  expect([...partitionV3(input, 17011)]).toEqual([
    4764293, 4645005, 4296566, 3580122, 4960898, 2830046, 88931,
  ]);
  expect([...partitionV3(new Uint8Array(), 1)]).toEqual([]);
  expect([...partitionV3(new Uint8Array(8 * 1024 * 1024 + 1), 65536)]).toEqual([8388608, 1]);
});
