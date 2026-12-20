export type AccountIdentity = {
  userId: string;
  sessionId: string;
  email: string;
};

export type Subscription = {
  id: string;
  status: string;
  cancelAtPeriodEnd: boolean;
  periodEnd: Date | null;
};

type OrganizationSummary = {
  id: string;
  name: string;
  vaultCount: number;
  deletingVaultCount: number;
  failedVaultCount: number;
  otherMemberCount: number;
};

export type OwnedOrganization = OrganizationSummary & { subscriptions: Subscription[] };

export type DeletionState = {
  signedInAt: number;
  organizations: OwnedOrganization[];
  joinedOrganizationCount: number;
};

export type DeletionOrganization = OrganizationSummary & {
  billingUrl: string | null;
  subscription: {
    status: string;
    cancelAtPeriodEnd: boolean;
    periodEnd: string | null;
  } | null;
};

export type AccountDeletionStatus = {
  userId: string;
  canDelete: boolean;
  requiresReauthentication: boolean;
  organizations: DeletionOrganization[];
  joinedOrganizationCount: number;
};
