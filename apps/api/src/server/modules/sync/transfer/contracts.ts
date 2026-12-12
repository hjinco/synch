export type BlobUploadInput = {
	vaultId: string;
	blobId: string;
	declaredSizeBytes: number;
	token: string | null | undefined;
	body: ReadableStream<Uint8Array>;
};

export type BlobUploadResponse = {
	ok: true;
	blobId: string;
};

export type BlobDownloadInput = {
	vaultId: string;
	blobId: string;
	token: string | null | undefined;
};

export interface UploadBlob {
	uploadBlob(input: BlobUploadInput): Promise<BlobUploadResponse>;
}

export interface DownloadBlob {
	downloadBlob(input: BlobDownloadInput): Promise<ReadableStream<Uint8Array> | null>;
}

export type BlobStageInput = {
	vaultId: string;
	blobId: string;
	sizeBytes: number;
	token: string | null | undefined;
};

export interface BlobCoordinator {
	canReadBlob(input: BlobDownloadInput): Promise<boolean>;
	stageBlob(input: BlobStageInput): Promise<void>;
	abortStagedBlob(input: Pick<BlobStageInput, "vaultId" | "blobId">): Promise<void>;
}

export interface BlobObjectKeyBuilder {
	blobObjectKey(vaultId: string, blobId: string): string;
}

export interface BlobObjectStorage {
	upload(
		key: string,
		body: ReadableStream<Uint8Array>,
		declaredSizeBytes: number,
	): Promise<{ size: number; sizeMismatch: boolean }>;
	download(key: string): Promise<ReadableStream<Uint8Array> | null>;
	delete(key: string): Promise<void>;
	deleteMany(keys: readonly string[]): Promise<{ failedKeys: readonly string[] }>;
	deleteByPrefix(prefix: string): Promise<void>;
	exists(key: string): Promise<boolean>;
}
