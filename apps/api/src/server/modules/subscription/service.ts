import {
  getSubscriptionPlanPolicy,
  organizationPolicy,
  type SubscriptionPlanPolicy,
  type SubscriptionProductIdsByPlanId,
} from "./policy";
import type { SubscriptionPolicyDataReader } from "./storage";

export interface SubscriptionPolicyReader {
  readOrganizationPolicy(organizationId: string): Promise<SubscriptionPlanPolicy>;
}

type Config = {
  productIdsByPlanId?: SubscriptionProductIdsByPlanId;
  dataReader?: SubscriptionPolicyDataReader;
};

export class SubscriptionService implements SubscriptionPolicyReader {
  constructor(private readonly config: Config = {}) {}

  async readOrganizationPolicy(organizationId: string) {
    if (!this.config.dataReader) return getSubscriptionPlanPolicy("free");
    const data = await this.config.dataReader.readOrganizationPolicyData(organizationId);
    return organizationPolicy(data, this.config, Date.now());
  }
}
