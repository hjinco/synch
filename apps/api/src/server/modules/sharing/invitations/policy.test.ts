import { expect, it } from "vitest";
import { invitationStatus } from "./policy";

it("expires pending invitations exactly at the deadline and preserves final decisions", () => {
  const invite = { status: "pending", expiresAt: new Date(100) };
  expect(invitationStatus(invite, 99)).toBe("pending");
  expect(invitationStatus(invite, 100)).toBe("expired");
  expect(invitationStatus({ ...invite, status: "accepted" }, 101)).toBe("accepted");
  expect(invitationStatus({ ...invite, status: "rejected" }, 101)).toBe("rejected");
});
