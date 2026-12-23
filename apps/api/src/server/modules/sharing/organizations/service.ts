import { memberChangeDecision } from "./policy";
import { type SubscriptionPolicyReader, organizationSharingPolicy } from "../../subscription";
import { vaultEnrollmentStatus } from "../../vault";
import { forbidden, type SharingAuthorization } from "../access/authorization";
import { isOrganizationManager } from "../access/policy";
import type { SharingRefreshService } from "../access/refresh";
import type {
  OrganizationMembership,
  OrganizationVaultGrant,
  SharingStore,
} from "../storage/contracts";
import { SharingError } from "../types";

type Store = Pick<
  SharingStore,
  | "organizations"
  | "members"
  | "invitations"
  | "organization"
  | "vaults"
  | "organizationGrants"
  | "rename"
  | "membership"
  | "changeOrganizationRole"
  | "removeOrganizationMember"
  | "audit"
>;

export class OrganizationService {
  constructor(
    private readonly store: Store,
    private readonly policy: SubscriptionPolicyReader,
    private readonly authorization: Pick<SharingAuthorization, "requireOrganization">,
    private readonly refreshes: Pick<SharingRefreshService, "flushOrganization">,
    private readonly config: { billingBaseURL?: string },
  ) {}

  private billingUrl(organizationId: string): string | null {
    return this.config.billingBaseURL
      ? new URL(
          `/billing?organizationId=${encodeURIComponent(organizationId)}`,
          this.config.billingBaseURL,
        ).toString()
      : null;
  }

  async listOrganizations(userId: string) {
    return Promise.all(
      (await this.store.organizations(userId)).map(async (org) => {
        const plan = await this.policy.readOrganizationPolicy(org.id);
        return {
          ...org,
          plan,
          sharing: organizationSharingPolicy(plan.id),
          billingUrl: this.billingUrl(org.id),
        };
      }),
    );
  }

  async listMembers(userId: string, organizationId: string) {
    const actor = await this.authorization.requireOrganization(userId, organizationId);
    return this.visibleMembers(actor);
  }

  async listInvitations(userId: string, organizationId: string) {
    const actor = await this.authorization.requireOrganization(userId, organizationId);
    return this.visibleInvitations(actor);
  }

  private visibleMembers(actor: OrganizationMembership) {
    return this.store.members(
      actor.organizationId,
      isOrganizationManager(actor.role) ? undefined : actor.userId,
    );
  }

  private async visibleInvitations(actor: OrganizationMembership) {
    return isOrganizationManager(actor.role) ? this.store.invitations(actor.organizationId) : [];
  }

  async organization(userId: string, organizationId: string) {
    const actor = await this.authorization.requireOrganization(userId, organizationId);
    const manage = isOrganizationManager(actor.role);
    const [organization, plan, members, vaults, grants, invitations] = await Promise.all([
      this.store.organization(organizationId),
      this.policy.readOrganizationPolicy(organizationId),
      this.visibleMembers(actor),
      this.store.vaults(organizationId),
      this.store.organizationGrants(organizationId, manage ? undefined : userId),
      this.visibleInvitations(actor),
    ]);
    const grantsByVault = new Map<string, Map<string, OrganizationVaultGrant>>();
    for (const grant of grants) {
      let vaultGrants = grantsByVault.get(grant.vaultId);
      if (!vaultGrants) {
        vaultGrants = new Map();
        grantsByVault.set(grant.vaultId, vaultGrants);
      }
      vaultGrants.set(grant.userId, grant);
    }
    const visibleVaults = vaults.map((vault) => {
      const vaultGrants = grantsByVault.get(vault.id);
      const actorGrant = vaultGrants?.get(userId);
      return {
        id: vault.id,
        name: vault.name,
        shared: vault.sharedAt !== null,
        personal: actorGrant?.isCreator === true,
        canManage: manage,
        status: vaultEnrollmentStatus(actorGrant),
        members: manage
          ? members.map((member) => {
              const memberGrant = vaultGrants?.get(member.id);
              return {
                userId: member.id,
                name: member.name,
                email: member.email,
                canManage: isOrganizationManager(member.role),
                status: vaultEnrollmentStatus(memberGrant),
              };
            })
          : [],
      };
    });
    return {
      id: organizationId,
      billingUrl: this.billingUrl(organizationId),
      name: organization!.name,
      role: actor.role,
      plan,
      sharing: organizationSharingPolicy(plan.id),
      members,
      vaults: visibleVaults,
      invitations,
    };
  }

  async rename(userId: string, organizationId: string, name: string) {
    await this.authorization.requireOrganization(userId, organizationId, true);
    await this.store.rename(organizationId, name);
  }

  async changeMember(
    userId: string,
    organizationId: string,
    targetId: string,
    role?: "admin" | "member",
  ) {
    const actor = await this.authorization.requireOrganization(userId, organizationId);
    const target = await this.store.membership(organizationId, targetId);
    if (!target) {
      if (!role) return { pending: !(await this.refreshes.flushOrganization(organizationId)) };
      forbidden();
    }
    const decision = memberChangeDecision(
      actor.role,
      target.role,
      userId === targetId,
      role ? "role" : "remove",
    );
    if (decision === "forbidden") forbidden();
    if (decision === "owner_protected")
      throw new SharingError(
        409,
        "owner_protected",
        "The organization owner cannot be removed or demoted here",
      );
    if (role) {
      await this.store.changeOrganizationRole(organizationId, targetId, role);
      await this.store.audit(organizationId, userId, "member_role_changed", targetId);
      return { pending: false };
    }
    await this.store.removeOrganizationMember(organizationId, targetId);
    await this.store.audit(organizationId, userId, "member_removed", targetId);
    return { pending: !(await this.refreshes.flushOrganization(organizationId)) };
  }
}
