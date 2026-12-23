import { isOrganizationManager } from "../access/policy";

export function canReadKeyRequest(
  requesterId: string,
  userId: string,
  enrollment: string,
  role: string,
) {
  return requesterId === userId || (enrollment === "active" && isOrganizationManager(role));
}
