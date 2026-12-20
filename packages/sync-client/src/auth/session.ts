export type AuthReadiness =
  | { state: "anonymous" }
  | { state: "verified"; token: string }
  | { state: "pending_network"; token: string }
  | { state: "rejected"; token: string };

// Auth state for UI display. Label formatting lives in the host app layer.
export type AuthStatus =
  // null until the identity is loaded. A loaded profile can have an empty name.
  | { state: "signed_in"; displayName: string | null }
  | { state: "pending_network" }
  | { state: "needs_relogin" }
  | { state: "not_signed_in" };

export function sessionReadiness(rawToken: string, status: AuthStatus): AuthReadiness {
  const token = rawToken.trim();
  if (!token) return { state: "anonymous" };

  switch (status.state) {
    case "signed_in":
      return { state: "verified", token };
    case "needs_relogin":
      return { state: "rejected", token };
    case "not_signed_in":
    case "pending_network":
      return { state: "pending_network", token };
  }
}
