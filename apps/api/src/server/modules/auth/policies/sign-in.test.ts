import { expect, it } from "vitest";
import { signInError, SIGN_UP_EMAIL_NOT_ALLOWED } from "./allowed-emails";
import { OIDC_PROVIDER_ID } from "../oidc/config";

const allowed = new Set(["member@example.org"]);
const user = { email: "other@example.org", emailVerified: true };
const oidc = { method: "oauth", action: "create-user", oauth: { providerId: OIDC_PROVIDER_ID } };

it("checks provider verification before the sign-up exemption, including returning users", () => {
  for (const action of ["create-user", "sign-in"]) {
    expect(
      signInError({ ...user, emailVerified: false }, { ...oidc, action }, allowed)?.error,
    ).toBe("email_not_verified");
  }
  expect(signInError(user, oidc, allowed)).toBeUndefined();
});
it("applies the allowlist only when creating an account", () => {
  const source = { method: "email", action: "create-user" };
  expect(signInError(user, source, allowed)?.error).toBe(SIGN_UP_EMAIL_NOT_ALLOWED.code);
  expect(signInError(user, { ...source, action: "sign-in" }, allowed)).toBeUndefined();
  expect(signInError({ ...user, email: "Member@example.org" }, source, allowed)).toBeUndefined();
});
