/** A deferred owner can block other entries in the same pull window. */
export function planPullPath(input: {
  reserved: boolean;
  owner: "none" | "external" | "moved";
  deferExternal: boolean;
  preferLatest: boolean;
}): "apply" | "defer" | "supersede" | "conflict" {
  if (input.owner === "none" && !input.reserved) return "apply";
  if (input.preferLatest) return "supersede";
  if (input.owner === "external" && input.deferExternal) return "defer";
  if (input.owner === "moved" && !input.reserved) return "supersede";
  return "conflict";
}
