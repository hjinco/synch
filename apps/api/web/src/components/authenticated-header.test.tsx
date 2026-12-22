import { render, screen, waitFor, within } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AccountMenu } from "./account-menu";
import { translator } from "../lib/i18n";
import { AuthPage } from "../pages/auth";
import { DevicePage } from "../pages/device";
import { requestUrl } from "../pages/fetch-test-helpers";
import { json, organization, session, useFlowFetch } from "../pages/flow-fixtures";
import { InvitationsPage } from "../pages/invitations";
import { OrganizationsPage } from "../pages/organizations";
import { VaultsRoute } from "../pages/vaults";

const fetchMock = useFlowFetch();

describe("shared authenticated top navigation bar", () => {
  it("shows brand, active org name, nav links, and avatar menu on /vaults with a single org", async () => {
    const singleOrg = {
      ...organization,
      name: "Personal Organization",
      sharing: { enabled: true },
      billingUrl: "https://synch.example/billing?organizationId=org-1",
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [singleOrg] });
      return json({ vaults: [] });
    });

    const t = await translator("vaults", "en");
    const root = createRootRoute();
    const orgVaults = createRoute({
      getParentRoute: () => root,
      path: "/o/$organizationId/vaults",
      component: () => <VaultsRoute organizationId="org-1" t={t} locale="en" />,
    });
    const orgsRoute = createRoute({
      getParentRoute: () => root,
      path: "/organizations",
      component: () => <div data-testid="organizations-screen">Organizations Screen</div>,
    });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/o/org-1/vaults?lang=en"] }),
      routeTree: root.addChildren([orgVaults, orgsRoute]),
    });

    render(<RouterProvider router={router} />);

    await screen.findByText("Personal Organization");
    const header = screen.getAllByRole("banner")[0];
    expect(within(header).getByRole("link", { name: "Synch" }).getAttribute("href")).toBe(
      "/vaults?lang=en",
    );
    expect(within(header).getByText("Personal Organization")).toBeTruthy();
    const vaultsLink = within(header).getByRole("link", { name: "Remote vaults" });
    expect(vaultsLink.getAttribute("aria-current")).toBe("page");
    const orgLink = within(header).getByRole("link", { name: "Organization" });
    expect(orgLink.getAttribute("href")).toContain("/organizations");
    expect(orgLink.getAttribute("href")).toContain("organizationId=org-1");
    expect(orgLink.getAttribute("href")).toContain("lang=en");
    const billingLink = within(header).getByRole("link", { name: "Billing" });
    expect(billingLink.getAttribute("href")).toBe(
      "https://synch.example/billing?organizationId=org-1",
    );
    expect(within(header).getByRole("button", { name: "Account menu for Owner" })).toBeTruthy();

    // Clicking Organization navigates client-side without full document reload
    await userEvent.click(orgLink);
    await screen.findByTestId("organizations-screen");
    expect(router.state.location.pathname).toBe("/organizations");
    expect(router.state.location.searchStr).toContain("organizationId=org-1");
    expect(router.state.location.searchStr).toContain("lang=en");
  });

  it("switches organizations client-side from the top bar organization pill", async () => {
    const second = { ...organization, id: "org-2", name: "Team Workspace", role: "admin" as const };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [organization, second] });
      return json({ vaults: [] });
    });

    const t = await translator("vaults", "en");
    const root = createRootRoute();
    const orgVaults = createRoute({
      getParentRoute: () => root,
      path: "/o/$organizationId/vaults",
      component: function OrgVaults() {
        const { organizationId } = orgVaults.useParams();
        return <VaultsRoute organizationId={organizationId} t={t} locale="en" />;
      },
    });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/o/org-1/vaults?lang=en"] }),
      routeTree: root.addChildren([orgVaults]),
    });

    render(<RouterProvider router={router} />);

    const switcher = await screen.findByRole("button", { name: "My organization" });
    await userEvent.click(switcher);
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Team Workspace" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/o/org-2/vaults"));
  });

  it("shows localized Billing link in top bar on /organizations when sharing is enabled", async () => {
    const sharedOrg = {
      ...organization,
      sharing: { enabled: true },
      billingUrl: "https://synch.example/billing?organizationId=org-1",
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [sharedOrg] });
      return json(sharedOrg);
    });

    render(<OrganizationsPage t={await translator("organizations", "ko")} locale="ko" />);
    await screen.findByRole("heading", { name: "My organization" });
    const header = screen.getAllByRole("banner")[0];
    const billingLink = within(header).getByRole("link", { name: "결제" });
    expect(billingLink.getAttribute("href")).toBe(
      "https://synch.example/ko/billing?organizationId=org-1",
    );
  });

  it("hides the empty Invitations section on /organizations when sharing is disabled", async () => {
    const personalOrg = {
      ...organization,
      sharing: { enabled: false },
      billingUrl: "https://synch.example/billing?organizationId=org-1",
      invitations: [],
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [personalOrg] });
      return json(personalOrg);
    });

    render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
    await screen.findByRole("heading", { name: "My organization" });
    expect(screen.queryByRole("heading", { name: "Invitations" })).toBeNull();
    expect(screen.queryByText("No pending invitations.")).toBeNull();
    // Billing link should not appear in top bar when sharing is disabled
    const header = screen.getAllByRole("banner")[0];
    expect(within(header).queryByRole("link", { name: "Billing" })).toBeNull();
  });

  it("navigates client-side to /vaults from Brand and Remote vaults on /invitations and /device", async () => {
    history.replaceState(null, "", "/invitations?invitationId=inv-1");
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url.includes("/v1/invitations/"))
        return json({
          organizationId: "org-1",
          organizationName: "Team",
          role: "member",
          status: "pending",
          vaults: [],
        });
      return json({ status: "pending" });
    });

    const invT = await translator("invitations", "en");
    const devT = await translator("device", "en");
    const root = createRootRoute();
    const invRoute = createRoute({
      getParentRoute: () => root,
      path: "/invitations",
      component: () => <InvitationsPage t={invT} locale="en" />,
    });
    const devRoute = createRoute({
      getParentRoute: () => root,
      path: "/device",
      component: () => <DevicePage t={devT} locale="en" />,
    });
    const vaultsRoute = createRoute({
      getParentRoute: () => root,
      path: "/vaults",
      component: () => <div data-testid="vaults-screen">Vaults Screen</div>,
    });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/invitations"] }),
      routeTree: root.addChildren([invRoute, devRoute, vaultsRoute]),
    });

    render(<RouterProvider router={router} />);
    await screen.findByText("Team");
    const invBrand = screen.getByRole("link", { name: "Synch" });
    expect(invBrand.getAttribute("href")).toBe("/vaults?lang=en");
    await userEvent.click(invBrand);
    await screen.findByTestId("vaults-screen");
    expect(router.state.location.pathname).toBe("/vaults");

    await router.navigate({ to: "/device" });
    await screen.findByRole("heading", { name: "Finish Synch sign-in in Obsidian" });
    const devBrand = screen.getByRole("link", { name: "Synch" });
    expect(devBrand.getAttribute("href")).toBe("/vaults?lang=en");
    const devVaults = screen.getByRole("link", { name: "Remote vaults" });
    await userEvent.click(devVaults);
    await screen.findByTestId("vaults-screen");
    expect(router.state.location.pathname).toBe("/vaults");
  });

  it("keeps external https://synch.run/ Brand link on unauthenticated /signin", async () => {
    fetchMock.mockResolvedValue(json(null));
    render(
      <AuthPage
        providers={{ google: false, github: false, emailAndPassword: true, oidc: null }}
        mode="signin"
        t={await translator<"signin" | "signup">("signin", "en")}
        locale="en"
      />,
    );
    expect(screen.getByRole("link", { name: "Synch" }).getAttribute("href")).toBe(
      "https://synch.run/",
    );
  });

  it("renders a leading icon on every AccountMenu item and separates personal actions with dividers", async () => {
    const second = { ...organization, id: "org-2", name: "Second org", role: "admin" as const };
    render(
      <AccountMenu
        user={session.user}
        t={await translator("vaults", "en")}
        locale="en"
        organizations={[organization, second]}
        selectedId={organization.id}
        onSelect={vi.fn()}
        settings={{ label: "Manage organizations", open: vi.fn() }}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    const menu = await screen.findByRole("menu");
    const items = [
      ...within(menu).getAllByRole("menuitemradio"),
      ...within(menu).getAllByRole("menuitem"),
    ];
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item.querySelector("svg")).toBeTruthy();
    }
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);
  });
});
