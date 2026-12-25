import { beforeEach, vi } from "bun:test";
import type { Organization } from "../lib/organizations";

export const session = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner" },
};
export const organization: Organization = {
  id: "org-1",
  name: "My organization",
  role: "owner",
  sharing: { enabled: true },
  members: [
    { ...session.user, role: "owner" },
    {
      id: "user-2",
      email: "member@example.com",
      name: "Member",
      role: "member",
    },
  ],
  invitations: [],
  vaults: [],
};
export const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

export function useFlowFetch() {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("fetch", fetchMock.mockReset());
  });
  return fetchMock;
}
