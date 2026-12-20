export type CoordinatorPurgeTransport = {
  refreshSharingAccess(vaultId: string): Promise<void>;
  purgeVault(vaultId: string): Promise<Response>;
};

export class CoordinatorPurgeWriter {
  constructor(private readonly transport: CoordinatorPurgeTransport) {}

  async purgeVault(vaultId: string): Promise<void> {
    await this.transport.refreshSharingAccess(vaultId);
    const response = await this.transport.purgeVault(vaultId);
    if (!response.ok) {
      throw new Error(`coordinator purge failed with status ${response.status}`);
    }
  }
}
