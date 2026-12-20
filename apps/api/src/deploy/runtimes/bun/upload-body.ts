import { limitBodySize } from "../../../server/modules/sync";

/** A length mismatch also rejects the reader. Settle both before reporting it
 * so adapters can safely discard a partial write or publish a complete one. */
export async function consumeUploadBody<T>(
  body: ReadableStream<Uint8Array>,
  declaredSizeBytes: number,
  consume: (readable: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<{ sizeMismatch: true; size: 0 } | { sizeMismatch: false; value: T }> {
  const limited = limitBodySize(body, declaredSizeBytes);
  const [consumer, length] = await Promise.allSettled([
    consume(limited.readable),
    limited.sizeMismatch,
  ]);
  if (length.status === "rejected") throw length.reason;
  if (length.value) return { size: 0, sizeMismatch: true };
  if (consumer.status === "rejected") throw consumer.reason;
  return { sizeMismatch: false, value: consumer.value };
}
