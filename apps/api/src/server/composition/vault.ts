import type { AppDb } from "../db/client";
import { createSharingStore, isOrganizationManager } from "../modules/sharing";
import type { SubscriptionPolicyReader } from "../modules/subscription";
import {
  CoordinatorPurgeWriter,
  createPurgeJobStore,
  type RetentionEmailQueue,
  createVaultOperations,
  createVaultStore,
  RunVaultRetentionService,
  VaultPurgeService,
  type CoordinatorPurgeTransport,
} from "../modules/vault";

export function createVaultService(config: {
  db: AppDb;
  policyReader: SubscriptionPolicyReader;
  coordinator: CoordinatorPurgeTransport;
}) {
  const store = createVaultStore(config.db);
  const sharingStore = createSharingStore(config.db);

  return createVaultOperations({
    store,
    policyReader: config.policyReader,
    purge: createVaultPurgeWorker(config.db, config.coordinator),
    canCreateInOrganization: async (userId, organizationId) => {
      const member = await sharingStore.membership(organizationId, userId);
      return isOrganizationManager(member?.role);
    },
  });
}

export function createVaultRetentionFeature(config: {
  notices?: RetentionEmailQueue;
  db: AppDb;
  policyReader: SubscriptionPolicyReader;
  coordinator: CoordinatorPurgeTransport;
}) {
  const store = createVaultStore(config.db);
  return new RunVaultRetentionService(
    store,
    config.policyReader,
    createVaultPurgeWorker(config.db, config.coordinator, config.notices),
  );
}

export function createVaultPurgeWorker(
  db: AppDb,
  coordinator: CoordinatorPurgeTransport,
  notices?: RetentionEmailQueue,
) {
  return new VaultPurgeService(
    createPurgeJobStore(db),
    new CoordinatorPurgeWriter(coordinator),
    notices,
  );
}
