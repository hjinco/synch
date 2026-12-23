import type { BlobObjectRepository } from "../../../server/engine";

const R2_LIST_BATCH_SIZE = 1000;

export class R2BlobObjectStorage implements BlobObjectRepository {
  readonly verifiesPutChecksum = true;
  constructor(private readonly bucket: R2Bucket) {}

  async putCiphertext(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    checksum: Uint8Array<ArrayBuffer>,
  ) {
    return this.putVerified(key, bytes, bytes.byteLength, checksum);
  }

  async putVerified(
    key: string,
    body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
    size: number,
    checksum: Uint8Array,
  ) {
    let object;
    try {
      object = await this.bucket.put(key, body, { sha256: checksum });
    } catch (error) {
      // Workers exposes R2 BadDigest as a numeric suffix. Other failures
      // may be lost acknowledgments and must go through recovery.
      if (error instanceof Error && error.message.endsWith("(10037)"))
        return "checksum_mismatch" as const;
      throw error;
    }
    const digest = object?.checksums.sha256;
    if (
      object?.key !== key ||
      object.size !== size ||
      !digest ||
      digest.byteLength !== checksum.length ||
      !new Uint8Array(digest).every((byte, i) => byte === checksum[i])
    ) {
      return "verify" as const;
    }
    return "stored" as const;
  }

  async download(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const object = await this.bucket.get(key);
    return object?.body ?? null;
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async deleteMany(keys: readonly string[]): Promise<{ failedKeys: readonly string[] }> {
    for (let index = 0; index < keys.length; index += R2_LIST_BATCH_SIZE) {
      const chunk = keys.slice(index, index + R2_LIST_BATCH_SIZE);
      if (chunk.length === 0) {
        continue;
      }
      try {
        await this.bucket.delete([...chunk]);
      } catch (error) {
        if (index === 0) {
          throw error;
        }
        return { failedKeys: keys.slice(index) };
      }
    }
    return { failedKeys: [] };
  }

  async deleteByPrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({
        prefix,
        cursor,
        limit: R2_LIST_BATCH_SIZE,
      });
      const keys = listed.objects.map((object) => object.key);
      const { failedKeys } = await this.deleteMany(keys);
      if (failedKeys.length > 0) {
        throw new Error(`r2 batch delete failed for ${failedKeys.length} key(s)`);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.bucket.head(key)) !== null;
  }
}
