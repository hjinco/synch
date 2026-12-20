import { isOrganizationManager } from "../access/policy";

export function memberChangeDecision(
  actorRole: string,
  targetRole: string,
  self: boolean,
  change: "role" | "remove",
) {
  if (targetRole === "owner") return "owner_protected";
  if (actorRole === "owner") return "allow";
  if (change === "role") return "forbidden";
  if (self || (isOrganizationManager(actorRole) && targetRole !== "admin")) return "allow";
  return "forbidden";
}
