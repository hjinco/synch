import type { RefreshTask } from "../sharing";
import { isRecentLogin, organizationBlocksDeletion, subscriptionBlocksDeletion } from "./policy";
import type { AccountStore } from "./storage";
import type {
  AccountDeletionStatus,
  AccountIdentity,
  DeletionOrganization,
  OwnedOrganization,
} from "./types";

export class AccountDeletionError extends Error {
  constructor(
    readonly status: 400 | 401 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class AccountService {
  constructor(
    private readonly store: AccountStore,
    private readonly deliverRefreshes: (tasks: RefreshTask[]) => Promise<unknown>,
    private readonly billingBaseUrl?: string,
  ) {}

  private organizationStatus(org: OwnedOrganization, now: number): DeletionOrganization {
    const { subscriptions, ...summary } = org;
    const blocking = subscriptions.find((sub) => subscriptionBlocksDeletion(sub, now));
    const url = blocking && this.billingBaseUrl ? new URL("/billing", this.billingBaseUrl) : null;
    url?.searchParams.set("organizationId", org.id);
    return {
      ...summary,
      billingUrl: url?.toString() ?? null,
      subscription: blocking
        ? {
            status: blocking.status,
            cancelAtPeriodEnd: blocking.cancelAtPeriodEnd,
            periodEnd: blocking.periodEnd?.toISOString() ?? null,
          }
        : null,
    };
  }

  async status(identity: AccountIdentity): Promise<AccountDeletionStatus> {
    const state = await this.store.read(identity);
    if (!state) throw new AccountDeletionError(401, "unauthorized", "Authentication required");
    const now = Date.now();
    const organizations = state.organizations.map((org) => this.organizationStatus(org, now));
    const requiresReauthentication = !isRecentLogin(state.signedInAt, now);
    return {
      userId: identity.userId,
      canDelete: !requiresReauthentication && !organizations.some(organizationBlocksDeletion),
      requiresReauthentication,
      organizations,
      joinedOrganizationCount: state.joinedOrganizationCount,
    };
  }

  async remove(identity: AccountIdentity, confirmEmail: string) {
    if (confirmEmail.trim() !== identity.email) {
      throw new AccountDeletionError(400, "email_mismatch", "Enter your account email to confirm");
    }
    const status = await this.status(identity);
    if (status.requiresReauthentication) {
      throw new AccountDeletionError(
        401,
        "reauthentication_required",
        "Sign in again to delete your account",
      );
    }
    const tasks = status.canDelete ? await this.store.remove(identity, status.organizations) : null;
    if (!tasks)
      throw new AccountDeletionError(
        409,
        "deletion_blocked",
        "Account deletion requirements have changed",
      );
    await this.deliverRefreshes(tasks);
  }
}
