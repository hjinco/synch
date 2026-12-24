import { jsonBody, requestUrl } from "./fetch-test-helpers";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AuthPage } from "./auth";
import { DevicePage } from "./device";
import { InvitationsPage } from "./invitations";
import { OrganizationsPage } from "./organizations";
import { translator } from "../lib/i18n";
import * as navigation from "../lib/navigation";
import { session, organization, json, useFlowFetch } from "./flow-fixtures";

const fetchMock = useFlowFetch();

describe("authentication", () => {
  const emailOnly = { google: false, github: false, emailAndPassword: true, oidc: null };
  it("keeps the callback URL and disables verification resend during cooldown", async () => {
    history.replaceState(
      null,
      "",
      "/signin?return_to=%2Fdevice%3Fuser_code%3DABCD&lang=ko",
    );
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(null)
        : requestUrl(input).includes("sign-in/email")
          ? json(
              { code: "EMAIL_NOT_VERIFIED", message: "Email not verified" },
              403,
            )
          : json({ ok: true }),
    );
    const t = await translator<"signin" | "signup">("signin", "en");
    render(<AuthPage providers={emailOnly} mode="signin" t={t} locale="ko" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), "owner@example.com");
    await user.type(screen.getByLabelText("Password"), "account-password");
    await user.click(screen.getByRole("button", { name: "Sign In" }));
    await screen.findByText("Email verification required");
    const auth = fetchMock.mock.calls.find(([url]) =>
      requestUrl(url).includes("sign-in/email"),
    )!;
    expect(jsonBody(auth[1]?.body)).toMatchObject({
      callbackURL: "http://localhost:3000/device?user_code=ABCD&lang=ko",
    });
    expect((screen.getByLabelText("Email") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(
      (
        screen.getByRole("button", {
          name: /Resend available/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    const signup = screen.getByRole("link", { name: "Sign up" });
    expect(
      new URL(signup.getAttribute("href")!, location.href).searchParams.get("return_to"),
    ).toContain("/device?user_code=ABCD");
  });
  it("shows the verification state for signup without a session token", async () => {
    fetchMock.mockImplementation(async () => json({ token: null }));
    render(
      <AuthPage
        providers={emailOnly}
        mode="signup"
        t={await translator<"signin" | "signup">("signup", "en")}
        locale="en"
      />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Name"), "New User");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Password"), "account-password");
    await user.click(screen.getByRole("button", { name: "Create Account" }));
    await screen.findByText("Check your email");
    expect(
      (screen.getByRole("button", { name: "Email Sent" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("device approval", () => {
  it("requires an explicit approval and exposes only the supported return URI", async () => {
    history.replaceState(
      null,
      "",
      "/device?user_code=abcd-efgh&return_uri=obsidian%3A%2F%2Fsynch-device-login",
    );
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : requestUrl(input).includes("?")
          ? json({ status: "pending" })
          : json({ ok: true }),
    );
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    const approve = await screen.findByRole("button", {
      name: "Allow Obsidian sign-in",
    });
    expect(
      fetchMock.mock.calls.every(([, init]) => init?.method !== "POST"),
    ).toBe(true);
    await userEvent.click(approve);
    const link = await screen.findByRole("link", {
      name: "Return to Obsidian",
    });
    expect(link.getAttribute("href")).toBe("obsidian://synch-device-login");
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/auth/device/approve",
      expect.objectContaining({
        body: JSON.stringify({ userCode: "ABCDEFGH" }),
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Allow Obsidian sign-in" }),
    ).toBeNull();
  });
  it("renders terminal-focused copy and hides Obsidian return button for synch-cli", async () => {
    history.replaceState(
      null,
      "",
      "/device?user_code=k7m2-p9q4&return_uri=obsidian%3A%2F%2Fsynch-device-login",
    );
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : requestUrl(input).includes("?")
          ? json({ status: "pending", client_id: "synch-cli" })
          : json({ ok: true }),
    );
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    const approve = await screen.findByRole("button", {
      name: "Allow CLI sign-in",
    });
    expect(
      screen.getByRole("heading", { name: "Finish Synch CLI sign-in" }),
    ).toBeTruthy();
    expect(
      screen.getByText('Only continue if you just ran "synch login" in your terminal.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Obsidian/i)).toBeNull();
    await userEvent.click(approve);
    await screen.findByText(
      "Synch CLI sign-in was allowed. Return to your terminal to finish.",
    );
    expect(screen.queryByRole("link", { name: "Return to Obsidian" })).toBeNull();
    expect(screen.queryByText(/Obsidian/i)).toBeNull();
  });
  it("renders generic client copy for unknown clients", async () => {
    history.replaceState(null, "", "/device?user_code=abcd-efgh");
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : requestUrl(input).includes("?")
          ? json({ status: "pending", client_id: "third-party-client" })
          : json({ ok: true }),
    );
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    await screen.findByRole("button", { name: "Allow sign-in" });
    expect(
      screen.getByRole("heading", { name: "Finish Synch sign-in" }),
    ).toBeTruthy();
    expect(screen.queryByText(/Obsidian/i)).toBeNull();
  });
  it("returns unauthenticated device users to sign-in", async () => {
    fetchMock.mockResolvedValue(json(null));
    const redirect = vi
      .spyOn(navigation, "signIn")
      .mockImplementation(() => {});
    render(<DevicePage t={await translator("device", "en")} locale="ko" />);
    await waitFor(() => expect(redirect).toHaveBeenCalledWith("ko"));
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("shows account switching and Go to vaults recovery when user_code is missing", async () => {
    history.replaceState(null, "", "/device");
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : json({ ok: true }),
    );
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    await screen.findByText("Logged in as owner@example.com");
    expect(
      screen.getByRole("button", { name: "Switch account" }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Start sign-in from Obsidian or the Synch CLI, then open the link it provides.",
      ),
    ).toBeTruthy();
    const vaultsLink = screen.getByRole("link", { name: "Go to vaults" });
    expect(vaultsLink.getAttribute("href")).toContain("/vaults?lang=en");
    const headerVaultsLink = screen.getByRole("link", { name: "Remote vaults" });
    expect(headerVaultsLink.getAttribute("href")).toContain("/vaults?lang=en");
  });
  it("switches accounts on device page while preserving query parameters and disables during approval", async () => {
    history.replaceState(
      null,
      "",
      "/device?user_code=abcd-efgh&return_uri=obsidian%3A%2F%2Fsynch-device-login",
    );
    const redirect = vi
      .spyOn(navigation, "signIn")
      .mockImplementation(() => {});
    let resolveApprove!: (response: Response) => void;
    fetchMock.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url.includes("/v1/auth/device/approve")) {
        return await new Promise<Response>((resolve) => {
          resolveApprove = resolve;
        });
      }
      if (url.includes("/v1/auth/sign-out") && init?.method === "POST") {
        return json({ ok: true });
      }
      return json({ status: "pending" });
    });
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    const approve = await screen.findByRole("button", {
      name: "Allow Obsidian sign-in",
    });
    const switchButton = screen.getByRole("button", {
      name: "Switch account",
    }) as HTMLButtonElement;
    expect(switchButton.disabled).toBe(false);

    const clickPromise = userEvent.click(approve);
    await waitFor(() => expect(switchButton.disabled).toBe(true));
    resolveApprove(json({ ok: true }));
    await clickPromise;
    await waitFor(() => expect(switchButton.disabled).toBe(false));

    await userEvent.click(switchButton);
    await waitFor(() => expect(redirect).toHaveBeenCalledWith("en"));
    expect(location.search).toBe(
      "?user_code=abcd-efgh&return_uri=obsidian%3A%2F%2Fsynch-device-login",
    );
  });
  it("recovers from a failed sign-out on device page without trapping Switch account", async () => {
    history.replaceState(null, "", "/device?user_code=abcd-efgh");
    const redirect = vi
      .spyOn(navigation, "signIn")
      .mockImplementation(() => {});
    fetchMock.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url.includes("/v1/auth/sign-out") && init?.method === "POST") {
        return json({ message: "Sign-out failed" }, 500);
      }
      return json({ status: "pending" });
    });
    render(<DevicePage t={await translator("device", "en")} locale="en" />);
    const switchButton = (await screen.findByRole("button", {
      name: "Switch account",
    })) as HTMLButtonElement;
    await userEvent.click(switchButton);
    await screen.findByText("Sign-out failed");
    expect(switchButton.disabled).toBe(false);
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe("organization management", () => {
  it("preserves role controls and exposes generated invitation links", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations")
        return json({ organizations: [organization] });
      if (init?.method === "POST")
        return json({
          url: "http://localhost:3000/invitations?invitationId=invite-1",
          emailSent: false,
        });
      return json(organization);
    });
    render(
      <OrganizationsPage
        t={await translator("organizations", "en")}
        locale="en"
      />,
    );
    await screen.findByRole("heading", { name: "My organization" });
    expect(screen.getAllByRole("combobox", { name: "Role for Member" })).toHaveLength(1);
    const user = userEvent.setup();
    await user.type(
      screen.getByLabelText("Email address"),
      "invited@example.com",
    );
    await user.click(screen.getByRole("button", { name: "Invite member" }));
    const link = (await screen.findByLabelText(
      "Invitation link",
    )) as HTMLInputElement;
    expect(link.value).toContain("invitationId=invite-1");
    const inviteResult = link.closest("#invite-result")!;
    const copyLiveRegion = inviteResult.querySelector<HTMLElement>('[role="status"][aria-live="polite"][aria-atomic="true"]');
    expect(copyLiveRegion).toBeTruthy();
    expect(copyLiveRegion?.textContent).toBe("");
    const copy = screen.getByRole("button", { name: "Copy link" });
    await user.click(copy);
    await screen.findByRole("button", { name: "Copied" });
    expect(inviteResult.querySelector('[role="status"]')).toBe(copyLiveRegion);
    expect(copyLiveRegion?.textContent).toBe("Copied");
    expect(copyLiveRegion?.className).toContain("sr-only");
    expect(await navigator.clipboard.readText()).toBe(link.value);

    const browser: { readonly clipboard?: Clipboard } = navigator;
    vi.spyOn(browser, "clipboard", "get").mockReturnValueOnce(undefined);
    await user.click(copy);
    await screen.findByText("Copy the selected link manually.");
    expect(inviteResult.querySelector('[role="status"]')).toBe(copyLiveRegion);
    expect(copyLiveRegion?.textContent).toBe("Copy the selected link manually.");
    expect(copyLiveRegion?.className).not.toContain("sr-only");
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
    expect(document.activeElement).toBe(link);
    expect(link.selectionStart).toBe(0);
    expect(link.selectionEnd).toBe(link.value.length);

    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    await user.click(copy);
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
    expect(document.activeElement).toBe(link);
    expect(link.selectionStart).toBe(0);
    expect(link.selectionEnd).toBe(link.value.length);
    const call = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "POST",
    )!;
    expect(jsonBody(call[1]?.body)).toEqual({
      email: "invited@example.com",
      role: "member",
    });
    const ownerRow = screen.getByText("owner@example.com").closest("[data-fluid-hover-index]")!;
    expect(within(ownerRow as HTMLElement).queryByRole("button")).toBeNull();
  });
  it("accepts member invitations and links to Open vaults", async () => {
    history.replaceState(null, "", "/invitations?invitationId=invite-1");
    fetchMock.mockImplementation(async (input, init) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : init?.method === "POST"
          ? json({ organizationId: "org-1" })
          : json({
              organizationId: "org-1",
              organizationName: "Team",
              role: "member",
              status: "pending",
              vaults: [],
            }),
    );
    render(
      <InvitationsPage t={await translator("invitations", "en")} locale="en" />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Accept invitation" }),
    );
    await screen.findByText(
      "Invitation accepted. Continue key setup in Obsidian.",
    );
    expect(
      screen.getByRole("link", { name: "Open vaults" }).getAttribute("href"),
    ).toContain("/vaults?lang=en");
    expect(
      screen.queryByRole("link", { name: "Manage organization" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Reject invitation" }),
    ).toBeNull();
  });
  it("accepts manager invitations and points to Manage organization", async () => {
    history.replaceState(null, "", "/invitations?invitationId=invite-2");
    fetchMock.mockImplementation(async (input, init) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : init?.method === "POST"
          ? json({ organizationId: "org-1" })
          : json({
              organizationId: "org-1",
              organizationName: "Team",
              role: "admin",
              status: "pending",
              vaults: [],
            }),
    );
    render(
      <InvitationsPage t={await translator("invitations", "en")} locale="en" />,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Accept invitation" }),
    );
    await screen.findByText(
      "Invitation accepted. Continue key setup in Obsidian.",
    );
    expect(
      screen
        .getByRole("link", { name: "Manage organization" })
        .getAttribute("href"),
    ).toContain("organizationId=org-1");
    expect(screen.queryByRole("link", { name: "Open vaults" })).toBeNull();
  });
  it("keeps signed-in controls and Go to vaults recovery when invitationId is missing", async () => {
    history.replaceState(null, "", "/invitations");
    fetchMock.mockImplementation(async (input) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : json({ message: "Not found" }, 404),
    );
    render(
      <InvitationsPage t={await translator("invitations", "en")} locale="en" />,
    );
    await screen.findByText(
      "Open the invitation link provided by your administrator.",
    );
    expect(screen.getByText("owner@example.com")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Switch account" }),
    ).toBeTruthy();
    const vaultsLink = screen.getByRole("link", { name: "Go to vaults" });
    expect(vaultsLink.getAttribute("href")).toContain("/vaults?lang=en");
    const headerVaultsLink = screen.getByRole("link", { name: "Remote vaults" });
    expect(headerVaultsLink.getAttribute("href")).toContain("/vaults?lang=en");
  });
  it("allows switching accounts when an invitation is unavailable", async () => {
    history.replaceState(null, "", "/invitations?invitationId=invite-1");
    const redirect = vi
      .spyOn(navigation, "signIn")
      .mockImplementation(() => {});
    fetchMock.mockImplementation(async (input, init) =>
      requestUrl(input).includes("get-session")
        ? json(session)
        : init?.method === "POST"
          ? json({ ok: true })
          : json({ message: "Forbidden" }, 403),
    );
    render(
      <InvitationsPage t={await translator("invitations", "en")} locale="en" />,
    );
    await screen.findByText(/This invitation is unavailable for this account/);
    await userEvent.click(
      screen.getByRole("button", { name: "Switch account" }),
    );
    await waitFor(() => expect(redirect).toHaveBeenCalledWith("en"));
  });
});
