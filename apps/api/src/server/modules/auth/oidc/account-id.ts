import { decodeJwt } from "jose";

// Better Auth verifies the ID token before calling accountSubject. Read the
// verified token itself because the UserInfo profile need not include iss.
// Migration 0009 uses SQLite json_array(issuer, account_id) for existing rows.
export function oidcAccountId(verifiedIdToken: string | undefined): string {
  if (!verifiedIdToken) throw new Error("OIDC sign-in requires an ID token.");
  const { iss, sub } = decodeJwt(verifiedIdToken);
  if (typeof iss !== "string" || !iss.trim() || typeof sub !== "string" || !sub.trim()) {
    throw new Error("OIDC sign-in requires an issuer and subject.");
  }
  return JSON.stringify([iss, sub]);
}
