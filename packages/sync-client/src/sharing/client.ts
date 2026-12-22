import { requestAuthenticatedJson } from "../http/authenticated-json";
import type {
  KeyTransferEnvelope,
  RemoteVaultKeyEnvelope,
} from "@synch/vault-crypto";
import {
  ApiRequestError,
  stripTrailingSlash,
  type HttpClient,
} from "@synch/sync-transport/http";

export type SharingRole = "owner" | "admin" | "member";
export interface SharingOrganizationPlan {
  id: string;
  name: string;
  limits: {
    syncedVaults: number;
    storageLimitBytes: number;
    versionHistoryRetentionDays?: number;
  };
}
export interface SharingOrganizationSummary {
  id: string;
  name: string;
  role: SharingRole;
  billingUrl?: string | null;
  plan?: SharingOrganizationPlan;
}

/** Only the collection endpoint can establish that a server predates sharing. */
export class OrganizationApiUnavailableError extends Error {
  constructor() {
    super("This server does not support organization sharing.");
    this.name = "OrganizationApiUnavailableError";
  }
}
export interface SharingVault {
  id: string;
  name: string;
  shared: boolean;
  personal: boolean;
  canManage: boolean;
  status: "active" | "pending_key" | "revoked" | null;
  members: {
    userId: string;
    name: string;
    email: string;
    canManage: boolean;
    status: string;
  }[];
}
export interface SharingOrganizationMember {
  id: string;
  name: string;
  email: string;
  role: SharingRole;
}
export interface SharingInvitation {
  id: string;
  organizationId: string;
  email: string;
  role: SharingRole | null;
  status: string;
  expiresAt: string | number;
  createdAt: string | number;
  inviterId: string;
}
export interface SharingInvitationDelivery {
  id: string;
  url: string;
  emailSent: boolean;
}
export interface SharingMemberRemovalResult {
  pending: boolean;
}
export interface SharingOrganization extends SharingOrganizationSummary {
  billingUrl?: string | null;
  sharing: { enabled: boolean; memberLimit: number };
  members?: SharingOrganizationMember[];
  invitations?: SharingInvitation[];
  vaults: SharingVault[];
}
export interface VaultKeyRequest {
  id: string;
  vaultId: string;
  userId: string;
  accessVersion: number;
  publicKey: string;
  purpose: "enrollment" | "recovery";
  status: "pending" | "approved" | "completed" | "canceled";
  envelopeJson: string | null;
  approvedBy: string | null;
  createdAt: number;
  expiresAt: number;
}

/** Captures one authenticated account and server for the lifetime of a key transfer. */
export class SharingClient {
  readonly apiBaseUrl: string;
  constructor(
    private readonly http: HttpClient,
    apiBaseUrl: string,
    private readonly token: string,
  ) {
    this.apiBaseUrl = stripTrailingSlash(apiBaseUrl);
  }
  async organizationSummaries(): Promise<SharingOrganizationSummary[]> {
    try {
      return (await this.request<{ organizations: SharingOrganizationSummary[] }>(
        "/v1/organizations",
      )).organizations;
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) {
        throw new OrganizationApiUnavailableError();
      }
      throw error;
    }
  }

  async organizations(): Promise<SharingOrganization[]> {
    const organizations = await this.organizationSummaries();
    return Promise.all(
      organizations.map((org) =>
        this.request<SharingOrganization>(
          organizationPath(org.id),
        ),
      ),
    );
  }
  inviteMember(
    organizationId: string,
    email: string,
    role: "admin" | "member" = "member",
  ): Promise<SharingInvitationDelivery> {
    return this.request<SharingInvitationDelivery>(
      `${organizationPath(organizationId)}/invitations`,
      "POST",
      { email, role },
    );
  }
  resendInvitation(
    organizationId: string,
    invitationId: string,
  ): Promise<SharingInvitationDelivery> {
    return this.request<SharingInvitationDelivery>(
      `${invitationPath(organizationId, invitationId)}/resend`,
      "POST",
    );
  }
  async cancelInvitation(
    organizationId: string,
    invitationId: string,
  ): Promise<void> {
    await this.request(
      `${invitationPath(organizationId, invitationId)}/cancel`,
      "POST",
    );
  }
  removeMember(
    organizationId: string,
    userId: string,
  ): Promise<SharingMemberRemovalResult> {
    return this.request<SharingMemberRemovalResult>(
      `${organizationPath(organizationId)}/members/${encodeURIComponent(userId)}`,
      "DELETE",
    );
  }
  async requests(vaultId: string): Promise<VaultKeyRequest[]> {
    return (
      await this.request<{ requests: VaultKeyRequest[] }>(requestsPath(vaultId))
    ).requests;
  }
  getRequest(vaultId: string, id: string): Promise<VaultKeyRequest> {
    return this.request(requestPath(vaultId, id));
  }
  start(
    vaultId: string,
    id: string,
    publicKey: string,
  ): Promise<VaultKeyRequest> {
    return this.request(requestsPath(vaultId), "POST", { id, publicKey });
  }
  async approve(
    request: VaultKeyRequest,
    envelope: KeyTransferEnvelope,
  ): Promise<void> {
    const path = requestPath(request.vaultId, request.id);
    await this.request(`${path}/approve`, "POST", { envelope });
  }
  async complete(
    request: VaultKeyRequest,
    envelope: RemoteVaultKeyEnvelope,
  ): Promise<void> {
    const path = requestPath(request.vaultId, request.id);
    await this.request(`${path}/complete`, "POST", { envelope });
  }
  async changePassword(
    vaultId: string,
    envelope: RemoteVaultKeyEnvelope,
  ): Promise<void> {
    await this.request(
      `/v1/vaults/${encodeURIComponent(vaultId)}/password-wrapper`,
      "PUT",
      { envelope },
    );
  }
  private request<T>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    return requestAuthenticatedJson(this.http, {
      url: this.apiBaseUrl + path,
      token: this.token,
      failureMessage: () => "Sharing request failed",
      method,
      body,
    });
  }
}

function organizationPath(organizationId: string) {
  return `/v1/organizations/${encodeURIComponent(organizationId)}`;
}

function invitationPath(organizationId: string, invitationId: string) {
  return `${organizationPath(organizationId)}/invitations/${encodeURIComponent(invitationId)}`;
}

function requestsPath(vaultId: string) {
  return `/v1/vaults/${encodeURIComponent(vaultId)}/key-requests`;
}

function requestPath(vaultId: string, id: string) {
  return `${requestsPath(vaultId)}/${encodeURIComponent(id)}`;
}
