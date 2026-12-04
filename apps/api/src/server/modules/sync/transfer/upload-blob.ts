import type {
	BlobUploadInput,
	BlobUploadResponse,
} from "./blob-transfer";

export interface UploadBlob {
	uploadBlob(input: BlobUploadInput): Promise<BlobUploadResponse>;
}
