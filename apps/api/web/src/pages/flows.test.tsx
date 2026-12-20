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
    expect(screen.getAllByRole("combobox", { name: "Role" })).toHaveLength(1);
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
    const copy = screen.getByRole("button", { name: "Copy link" });
    await user.click(copy);
    await screen.findByRole("button", { name: "Copied" });
    expect(await navigator.clipboard.readText()).toBe(link.value);

    const browser: { readonly clipboard?: Clipboard } = navigator;
    vi.spyOn(browser, "clipboard", "get").mockReturnValueOnce(undefined);
    await user.click(copy);
    await screen.findByText("Copy the selected link manually.");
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
  it("accepts invitations and points to the accepted organization", async () => {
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
      screen
        .getByRole("link", { name: "Manage organization" })
        .getAttribute("href"),
    ).toContain("organizationId=org-1");
    expect(
      screen.queryByRole("button", { name: "Reject invitation" }),
    ).toBeNull();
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
