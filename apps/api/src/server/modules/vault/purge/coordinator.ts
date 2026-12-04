export type CoordinatorPurgeTransport = {
	purgeVault(vaultId: string): Promise<Response>;
};

export class CoordinatorPurgeWriter {
	constructor(private readonly transport: CoordinatorPurgeTransport) {}

	async purgeVault(vaultId: string): Promise<void> {
		const response = await this.transport.purgeVault(vaultId);
		if (!response.ok) {
			throw new Error(`coordinator purge failed with status ${response.status}`);
		}
	}
}
