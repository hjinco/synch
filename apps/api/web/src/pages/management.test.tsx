import { requestUrl } from "./fetch-test-helpers";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OrganizationsPage } from "./organizations";
import { VaultsPage } from "./vaults";
import { translator } from "../lib/i18n";
import { session, organization, json, useFlowFetch } from "./flow-fixtures";

const fetchMock = useFlowFetch();

describe("management loading feedback", () => {
  function deferredResponse() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("offers retry only after a vault loading error", async () => {
    const retry = deferredResponse();
    let failed = false;
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") {
        if (!failed) {
          failed = true;
          return json({ message: "Connection interrupted" }, 503);
        }
        return retry.promise;
      }
      if (url.startsWith("/v1/organizations/")) return json(organization);
      return json({
        vaults: [{ id: "v1", name: "My notes", organizationId: "org-1", createdAt: "2026-01-01" }],
      });
    });
    render(
      <VaultsPage
        organizationId="org-1"
        openOrganization={vi.fn()}
        t={await translator("vaults", "en")}
        locale="en"
      />,
    );
    await screen.findByText("Connection interrupted");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await act(async () => retry.resolve(json({ organizations: [organization] })));
    await screen.findByText("My notes");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("copies vault ID and CLI connect command from vault row actions with inline feedback", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [organization] });
      return json({
        vaults: [
          {
            id: "11111111-1111-1111-1111-111111111111",
            name: "My notes",
            organizationId: "org-1",
            createdAt: "2026-01-01",
          },
        ],
      });
    });
    render(
      <VaultsPage
        organizationId="org-1"
        openOrganization={vi.fn()}
        t={await translator("vaults", "en")}
        locale="en"
      />,
    );
    await screen.findByText("My notes");
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Actions for My notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy vault ID" }));
    await screen.findByText("Vault ID copied");
    expect(await navigator.clipboard.readText()).toBe("11111111-1111-1111-1111-111111111111");

    await user.click(screen.getByRole("button", { name: "Actions for My notes" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy CLI command" }));
    await screen.findByText("CLI command copied");
    expect(await navigator.clipboard.readText()).toBe(
      "synch vault connect --vault-id 11111111-1111-1111-1111-111111111111",
    );
  });

  it.each(["save", "refresh"])(
    "ignores a late %s after leaving organization settings",
    async (pending) => {
      const delayed = deferredResponse();
      const detailPath = `/v1/organizations/${organization.id}`;
      let saves = 0;
      let reads = 0;
      fetchMock.mockImplementation(async (input, init) => {
        if (requestUrl(input).includes("get-session")) return json(session);
        if (requestUrl(input) !== detailPath) return json({ organizations: [organization] });
        if (init?.method === "PATCH") {
          saves++;
          return pending === "save" ? delayed.promise : json({});
        }
        reads++;
        return reads === 1 ? json(organization) : delayed.promise;
      });
      const view = render(
        <OrganizationsPage t={await translator("organizations", "en")} locale="en" />,
      );
      await userEvent.click(await screen.findByRole("button", { name: "Rename" }));
      const expectedReads = pending === "save" ? 1 : 2;
      await waitFor(() => {
        expect(saves).toBe(1);
        expect(reads).toBe(expectedReads);
      });
      const leavingRequest = fetchMock.mock.calls.at(-1)?.[1];
      view.unmount();
      history.replaceState(null, "", "/o/other/vaults");
      localStorage.setItem("synch.organization.user-1", "other");
      await act(async () => delayed.resolve(json(organization)));
      expect(leavingRequest?.signal?.aborted).toBe(true);
      expect(reads).toBe(expectedReads);
      expect(location.search).toBe("");
      expect(localStorage.getItem("synch.organization.user-1")).toBe("other");
    },
  );

  it("cancels settings requests when navigation starts and recovers if the user returns immediately", async () => {
    const save = deferredResponse();
    const destination = deferredResponse();
    const t = await translator("organizations", "en");
    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "/organizations",
      component: () => <OrganizationsPage t={t} locale="en" />,
    });
    const vaults = createRoute({
      getParentRoute: () => root,
      path: "/vaults",
      loader: async () => {
        await destination.promise;
      },
    });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/organizations"] }),
      routeTree: root.addChildren([settings, vaults]),
    });
    let saveSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation(async (input, init) => {
      if (requestUrl(input).includes("get-session")) return json(session);
      if (requestUrl(input) === "/v1/organizations") return json({ organizations: [organization] });
      if (init?.method === "PATCH") {
        saveSignal = init.signal;
        return save.promise;
      }
      return json(organization);
    });
    render(<RouterProvider router={router} />);
    const rename = await screen.findByRole("button", { name: "Rename" });
    await userEvent.click(rename);
    expect(saveSignal?.aborted).toBe(false);
    act(() => router.history.push("/vaults"));
    expect(saveSignal?.aborted).toBe(true);
    expect(screen.getByRole("heading", { name: organization.name })).toBeTruthy();
    localStorage.setItem("synch.organization.user-1", "other");
    await act(async () => save.resolve(json({})));
    expect(localStorage.getItem("synch.organization.user-1")).toBe("other");
    act(() => router.history.back());
    await waitFor(() => expect((rename as HTMLButtonElement).disabled).toBe(false));
    expect(localStorage.getItem("synch.organization.user-1")).toBe(organization.id);
    await act(async () => destination.resolve(json({})));
  });

  it("restores the selected organization after a failed switch", async () => {
    history.replaceState({ key: "current" }, "", "/organizations?organizationId=org-1");
    const replaceUrl = vi.spyOn(history, "replaceState");
    const switching = deferredResponse();
    const other = { ...organization, id: "org-2", name: "Other workspace" };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [organization, other] });
      if (url.endsWith("org-2")) return switching.promise;
      return json(organization);
    });
    render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
    await screen.findByRole("heading", { name: "My organization" });
    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Other workspace" }));
    expect(screen.queryByLabelText("Email address")).toBeNull();
    await act(async () => switching.resolve(json({ message: "Try again" }, 503)));
    await screen.findByText("Try again");
    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    expect(
      (await screen.findByRole("menuitemradio", { name: "My organization" })).getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(screen.getByLabelText("Email address")).toBeTruthy();
    expect(location.search).toContain("organizationId=org-1");
    // Replacing an already-canonical URL would start another router navigation.
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it("marks only the submitted action busy and preserves failed invitation input", async () => {
    const invitation = deferredResponse();
    fetchMock.mockImplementation(async (input, init) => {
      if (requestUrl(input).includes("get-session")) return json(session);
      if (requestUrl(input) === "/v1/organizations") return json({ organizations: [organization] });
      if (init?.method === "POST") return invitation.promise;
      return json(organization);
    });
    render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
    const email = await screen.findByLabelText("Email address");
    await userEvent.type(email, "invite@example.com");
    const invite = screen.getByRole("button", { name: "Invite member" });
    await userEvent.click(invite);
    await userEvent.click(invite);
    expect(invite.getAttribute("aria-busy")).toBe("true");
    expect(
      screen.getByRole("button", { name: "Remove member Member" }).getAttribute("aria-busy"),
    ).toBe("false");
    expect(screen.getByText("member@example.com")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    await act(async () => invitation.resolve(json({ message: "Invitation failed" }, 503)));
    await screen.findByText("Invitation failed");
    expect((email as HTMLInputElement).value).toBe("invite@example.com");
    expect((invite as HTMLButtonElement).disabled).toBe(false);
    expect(invite.getAttribute("aria-busy")).toBe("false");
  });

  it("exposes scoped accessible names for member and invitation row controls", async () => {
    const detailed = {
      ...organization,
      members: [
        ...organization.members,
        { id: "user-3", email: "nameless@example.com", name: "", role: "admin" as const },
      ],
      invitations: [
        {
          id: "inv-1",
          email: "invitee@example.com",
          role: "member" as const,
          status: "pending" as const,
          expiresAt: "2099-01-01T00:00:00Z",
        },
        {
          id: "inv-2",
          email: "expired@example.com",
          role: "member" as const,
          status: "pending" as const,
          expiresAt: "2020-01-01T00:00:00Z",
        },
      ],
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [detailed] });
      return json(detailed);
    });
    render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
    await screen.findByRole("heading", { name: "My organization" });
    expect(screen.getByRole("combobox", { name: "Role for Member" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove member Member" }).textContent).toBe(
      "Remove member",
    );
    expect(screen.getByRole("combobox", { name: "Role for nameless@example.com" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Remove member nameless@example.com" }).textContent,
    ).toBe("Remove member");
    expect(
      screen.getByRole("button", { name: "Resend invitation to invitee@example.com" }).textContent,
    ).toBe("Resend");
    expect(
      screen.getByRole("button", { name: "Cancel invitation for invitee@example.com" }).textContent,
    ).toBe("Cancel invitation");
    expect(
      screen.queryByRole("button", { name: "Resend invitation to expired@example.com" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Cancel invitation for expired@example.com" }).textContent,
    ).toBe("Cancel invitation");
  });
});

it("retries only the read after an invitation succeeds but refreshing fails", async () => {
  let detailRequests = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const url = requestUrl(input);
    if (url.includes("get-session")) return json(session);
    if (url === "/v1/organizations") return json({ organizations: [organization] });
    if (init?.method === "POST")
      return json({
        url: "http://localhost:3000/invitations?invitationId=created",
        emailSent: false,
      });
    detailRequests += 1;
    return detailRequests === 2 ? json({ message: "Temporary outage" }, 503) : json(organization);
  });
  render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
  await userEvent.type(await screen.findByLabelText("Email address"), "new@example.com");
  await userEvent.click(screen.getByRole("button", { name: "Invite member" }));
  const message = await screen.findByText(
    "Changes saved, but the latest data could not be loaded. Refresh to continue.",
  );
  expect(message.closest(".org-invitations")).toBeTruthy();
  expect(screen.getByLabelText("Invitation link").closest(".org-invitations")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Invite member" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Invite member" }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect((screen.getByLabelText("Invitation link") as HTMLInputElement).value).toContain(
    "invitationId=created",
  );
  expect(detailRequests).toBe(3);
});

it.each([
  [null, "No organizations to manage"],
  ["org-1", "You can’t manage this organization"],
] as const)(
  "shows member guidance without management access at %s",
  async (organizationId, heading) => {
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : json({ organizations: [{ ...organization, role: "member" }] }),
    );
    render(
      <VaultsPage
        organizationId={organizationId}
        openOrganization={vi.fn()}
        t={await translator("vaults", "en")}
        locale="en"
      />,
    );
    await screen.findByRole("heading", { name: heading });
    expect(screen.queryByText("How to start syncing")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create vault" })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(
      false,
    );
  },
);

it("keeps an inaccessible vault URL until the user chooses an available organization", async () => {
  const open = vi.fn();
  fetchMock.mockImplementation(async (input) =>
    requestUrl(input).includes("get-session")
      ? json(session)
      : json({ organizations: [organization] }),
  );
  localStorage.setItem("synch.organization.user-1", organization.id);
  render(
    <VaultsPage
      organizationId="removed"
      openOrganization={open}
      t={await translator("vaults", "en")}
      locale="en"
    />,
  );
  await screen.findByRole("heading", { name: "You can’t manage this organization" });
  expect(open).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(
    false,
  );
  expect(screen.queryByRole("button", { name: "Create vault" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
  await userEvent.click(await screen.findByRole("menuitemradio", { name: organization.name }));
  expect(open).toHaveBeenCalledWith(organization.id);
});

it("guides first-time users into Obsidian and refreshes the list on return", async () => {
  let pluginCreatedVault = false;
  fetchMock.mockImplementation(async (input) => {
    const url = requestUrl(input);
    if (url.includes("get-session")) return json(session);
    if (url === "/v1/organizations") return json({ organizations: [organization] });
    if (url.startsWith("/v1/organizations/")) return json(organization);
    return json({
      vaults: pluginCreatedVault
        ? [{ id: "v1", name: "From Obsidian", organizationId: "org-1", createdAt: "2026-01-01" }]
        : [],
    });
  });
  render(
    <VaultsPage
      organizationId="org-1"
      openOrganization={vi.fn()}
      t={await translator("vaults", "en")}
      locale="en"
    />,
  );
  await screen.findByRole("heading", { name: "Start syncing your Obsidian vault" });
  expect(screen.getByRole("link", { name: "Get Synch for Obsidian" }).getAttribute("href")).toBe(
    "https://community.obsidian.md/plugins/synch",
  );
  expect(
    screen
      .getByRole("link", { name: "Already installed? Open Synch settings" })
      .getAttribute("href"),
  ).toBe("obsidian://synch-device-login");
  expect(screen.getByText(/sign in with owner@example.com/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create on the web instead" })).toBeNull();
  expect(screen.queryByRole("region", { name: "My organization" })).toBeNull();
  pluginCreatedVault = true;
  fireEvent.focus(window);
  await screen.findByText("From Obsidian");
  expect(screen.queryByRole("heading", { name: "Start syncing your Obsidian vault" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect in Obsidian" })).toBeNull();
});

it.each([
  ["", null, "org-1"],
  ["", "org-2", "org-2"],
  ["?organizationId=org-1", "org-2", "org-2"],
  ["", "removed", "org-1"],
])(
  "resolves a legacy link %s with remembered organization %s",
  async (query, remembered, expected) => {
    history.replaceState(null, "", `/vaults${query}`);
    if (remembered) localStorage.setItem("synch.organization.user-1", remembered);
    const open = vi.fn();
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : json({ organizations: [organization, { ...organization, id: "org-2" }] }),
    );
    const t = await translator("vaults", "en");
    render(<VaultsPage organizationId={null} openOrganization={open} t={t} locale="en" />);
    await waitFor(() => expect(open).toHaveBeenCalledWith(expected, true));
    expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(
      false,
    );
  },
);

it("links empty organization vault lists directly to Remote vaults for that organization", async () => {
  fetchMock.mockImplementation(async (input) => {
    const url = requestUrl(input);
    if (url.includes("get-session")) return json(session);
    if (url === "/v1/organizations") return json({ organizations: [organization] });
    return json({ ...organization, vaults: [] });
  });
  render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
  const emptyCopy = await screen.findByText(
    "No vaults available. Create a vault from Remote vaults.",
  );
  const emptyContainer = emptyCopy.parentElement!;
  const link = emptyContainer.querySelector("a");
  expect(link).toBeTruthy();
  expect(link?.textContent).toBe("Remote vaults");
  expect(link?.getAttribute("href")).toBe("http://localhost:3000/o/org-1/vaults?lang=en");
});

it.each(["en", "de", "ja", "ko", "zh-cn", "zh-tw"] as const)(
  "uses consistent Synch and Synchrun naming in VaultSetup copy for %s",
  async (locale) => {
    const t = await translator("vaults", locale);
    expect(t("emptyGuideInstallBody")).toContain("Synch");
    expect(t("emptyGuideInstallBody")).toContain("Synchrun");
    expect(t("setupSignIn", { email: "demo@example.com" })).toContain("Synchrun");
    expect(t("setupCreateBody")).not.toContain("Synch");
    expect(t("setupConnectBody", { name: "Notes" })).toContain("Synchrun");
  },
);
