import { expect, it } from "vitest";
import { canReadKeyRequest } from "./policy";

it("allows pending members to see their own request and limits other requests to enrolled managers", () => {
  expect(canReadKeyRequest("a", "a", "pending_key", "member")).toBe(true);
  expect(canReadKeyRequest("a", "b", "pending_key", "owner")).toBe(false);
  expect(canReadKeyRequest("a", "b", "active", "member")).toBe(false);
  expect(canReadKeyRequest("a", "b", "active", "admin")).toBe(true);
});
