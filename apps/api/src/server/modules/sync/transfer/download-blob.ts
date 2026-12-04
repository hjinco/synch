import type { BlobDownloadInput } from "./blob-transfer";

export interface DownloadBlob {
	downloadBlob(input: BlobDownloadInput): Promise<ReadableStream<Uint8Array> | null>;
}
