import { expect, it } from "bun:test";
import { sessionReadiness, type AuthStatus } from "./session";

const cases = [
  [{ state: "not_signed_in" }, "pending_network"],
  [{ state: "pending_network" }, "pending_network"],
  [{ state: "needs_relogin" }, "rejected"],
  [{ state: "signed_in", displayName: "Ada" }, "verified"],
] as const satisfies readonly (readonly [AuthStatus, string])[];

it.each(cases)("derives readiness from the stored token and %o", (status, state) => {
  expect(sessionReadiness("  ", status)).toEqual({ state: "anonymous" });
  expect(sessionReadiness(" token ", status)).toEqual({ state, token: "token" });
});
