import { jsonBody, requestUrl } from "./fetch-test-helpers";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import type { Translator } from "../lib/i18n";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthPage } from "./auth";
import { DevicePage } from "./device";
import { InvitationsPage } from "./invitations";
import { OrganizationsPage } from "./organizations";
import { VaultsPage } from "./vaults";
import {
  CreateVaultDialog,
  DeleteVaultDialog,
} from "../components/vault-dialogs";
import { translator } from "../lib/i18n";
import * as navigation from "../lib/navigation";
import type { Organization } from "../lib/organizations";

const cryptoMock = vi.hoisted(() => ({
  validateVaultPassword: vi.fn(),
  createPasswordWrappedRemoteVaultKey: vi.fn(),
}));
vi.mock("../../vendor/vault-crypto.js", () => cryptoMock);
const session = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner" },
};
const organization: Organization = {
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
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
function SwitchingVaults({ t }: { t: Translator<"vaults"> }) {
  const [id, setId] = useState("org-1");
  return <VaultsPage key={id} organizationId={id} openOrganization={setId} t={t} locale="en" />;
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
  localStorage.clear();
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  cryptoMock.validateVaultPassword.mockReset().mockReturnValue({ ok: true });
  cryptoMock.createPasswordWrappedRemoteVaultKey.mockReset();
});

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

describe("vault safety", () => {
  it("creates using only the wrapped key envelope and prevents duplicate submits", async () => {
    const envelope = {
      version: 1,
      kdf: { name: "argon2id" },
      wrap: { ciphertext: "encrypted" },
    };
    const rawKey = new Uint8Array([1, 2, 3]);
    let finish!: (value: {
      envelope: typeof envelope;
      remoteVaultKey: Uint8Array;
    }) => void;
    cryptoMock.createPasswordWrappedRemoteVaultKey.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fetchMock.mockResolvedValue(json({ id: "vault-1" }));
    const success = vi.fn();
    const close = vi.fn();
    render(
      <CreateVaultDialog
        organizationId="org-1"
        t={await translator("vaults", "en")}
        onClose={close}
        onSuccess={success}
      />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Vault name"), "Vault");
    await user.type(
      screen.getByLabelText("Vault password"),
      "secret-vault-passphrase",
    );
    await user.type(
      screen.getByLabelText("Confirm vault password"),
      "secret-vault-passphrase",
    );
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    expect(
      (screen.getByRole("button", { name: "Creating..." }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);
    await user.keyboard("{Escape}");
    expect(close).not.toHaveBeenCalled();
    await act(async () => finish({ envelope, remoteVaultKey: rawKey }));
    await waitFor(() => expect(success).toHaveBeenCalledWith("Vault"));
    expect(
      cryptoMock.createPasswordWrappedRemoteVaultKey,
    ).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(jsonBody(fetchMock.mock.calls[0][1]?.body)).toEqual({
      name: "Vault",
      organizationId: "org-1",
      initialWrapper: { kind: "password", envelope },
    });
    expect([...rawKey]).toEqual([0, 0, 0]);
  });
  it("rejects password mismatches without creating or uploading a key", async () => {
    render(
      <CreateVaultDialog
        organizationId="org-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={() => {}}
      />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Vault name"), "Vault");
    await user.type(
      screen.getByLabelText("Vault password"),
      "correct-passphrase",
    );
    await user.type(
      screen.getByLabelText("Confirm vault password"),
      "different-passphrase",
    );
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    await screen.findByText("Passwords do not match.");
    expect(
      cryptoMock.createPasswordWrappedRemoteVaultKey,
    ).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["deleted", "failed", "running", "queued"])("requires the exact vault name and reports the deletion result (%s)", async (result) => {
    fetchMock
      .mockResolvedValueOnce(json({ message: "Try again" }, 503))
      .mockResolvedValueOnce(json({ vault: { deletionStatus: result } }, result === "deleted" ? 200 : 202));
    const success = vi.fn();
    render(
      <DeleteVaultDialog
        vault={{
          id: "vault-1",
          name: "My Vault",
          organizationId: "org-1",
          createdAt: "2026-01-01",
        }}
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={success}
      />,
    );
    const button = screen.getByRole("button", {
      name: "Delete permanently",
    }) as HTMLButtonElement;
    const input = screen.getByLabelText("Type the vault name to confirm");
    const user = userEvent.setup();
    await user.type(input, "My vault");
    expect(button.disabled).toBe(true);
    await user.clear(input);
    await user.type(input, "My Vault");
    await user.click(button);
    await screen.findByText("Try again");
    expect(button.disabled).toBe(false);
    expect(success).not.toHaveBeenCalled();
    await user.click(button);
    await waitFor(() => expect(success).toHaveBeenCalledWith("My Vault", result));
  });
  it("shows completion when a retry removes a deleting vault", async () => {
    const pending = { id: "v1", name: "Notes", organizationId: organization.id, createdAt: "2026-01-01", deletionStatus: "failed" };
    let vaults = [pending];
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [organization] });
      return json({ vaults });
    });
    render(<VaultsPage organizationId={organization.id} openOrganization={vi.fn()} t={await translator("vaults", "en")} locale="en" />);
    await screen.findByText("Notes");
    vaults = [];
    fireEvent.focus(window);
    await screen.findByText("Deleted remote vault “Notes”.");
    expect(screen.queryByText("Notes")).toBeNull();
  });
  it("switches between managed organizations and targets actions to the selected vault list", async () => {
    const other = { ...organization, id: "org-2", name: "Second organization", role: "admin" };
    const member = { ...organization, id: "org-3", role: "member" };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations")
        return json({ organizations: [organization, other, member] });
      if (url.endsWith("org-2")) return json(other);
      if (url.includes("/v1/organizations/")) return json(organization);
      return json({
        vaults: [
          { id: "v3", name: "Member vault", organizationId: "org-3", createdAt: "2026-01-01" },
          {
            id: "v1",
            name: "Visible",
            organizationId: "org-1",
            createdAt: "2026-01-01",
            deletionStatus: "queued",
          },
          {
            id: "v2",
            name: "Other organization",
            organizationId: "org-2",
            createdAt: "2026-01-01",
          },
        ],
      });
    });
    render(<SwitchingVaults t={await translator("vaults", "en")} />);
    await screen.findByText("Visible");
    expect(screen.queryByText("Other organization")).toBeNull();
    expect(screen.queryByText(organization.name)).toBeNull();
    expect(screen.queryByText("Member vault")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    const queuedActions = screen.getByLabelText("Actions for Visible");
    expect(queuedActions.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(queuedActions);
    expect(queuedActions.getAttribute("aria-expanded") === "true").toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Owner" }));
    expect((await screen.findByRole("menuitemradio", { name: organization.name })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
    await userEvent.click(screen.getByRole("menuitemradio", { name: other.name }));
    const actions = await screen.findByLabelText("Actions for Other organization");
    expect(screen.queryByText("Visible")).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults?organizationId=org-2&"))).toBe(true);
    await userEvent.click(actions);
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await screen.findByRole("dialog");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(actions));
    await userEvent.keyboard("{ArrowDown}");
    const deleteItem = await screen.findByRole("menuitem", { name: "Delete" });
    await waitFor(() => expect(document.activeElement).toBe(deleteItem));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(actions.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(actions));
    cryptoMock.createPasswordWrappedRemoteVaultKey.mockResolvedValue({
      envelope: { version: 1 }, remoteVaultKey: new Uint8Array([1, 2, 3]),
    });
    await userEvent.click(screen.getByRole("button", { name: "Create vault" }));
    const dialog = within(screen.getByRole("dialog"));
    await userEvent.type(dialog.getByLabelText("Vault name"), "New team vault");
    await userEvent.type(dialog.getByLabelText("Vault password"), "secret-vault-passphrase");
    await userEvent.type(dialog.getByLabelText("Confirm vault password"), "secret-vault-passphrase");
    await userEvent.click(dialog.getByRole("button", { name: "Create vault" }));
    await waitFor(() => {
      const creation = fetchMock.mock.calls.find(([url, init]) => url === "/v1/vaults" && init?.method === "POST");
      expect(creation).toBeTruthy();
      expect(jsonBody(creation![1]?.body).organizationId).toBe("org-2");
    });
    await screen.findByRole("dialog", { name: "Connect “New team vault” in Obsidian" });
    expect(screen.getByText(/select “New team vault”/)).toBeTruthy();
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

describe("management loading feedback", () => {
  function deferredResponse() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((done) => { resolve = done; });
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
      return json({ vaults: [{ id: "v1", name: "My notes", organizationId: "org-1", createdAt: "2026-01-01" }] });
    });
    render(<VaultsPage organizationId="org-1" openOrganization={vi.fn()} t={await translator("vaults", "en")} locale="en" />);
    await screen.findByText("Connection interrupted");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await act(async () => retry.resolve(json({ organizations: [organization] })));
    await screen.findByText("My notes");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each(["save", "refresh"])("ignores a late %s after leaving organization settings", async (pending) => {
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
    const view = render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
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
  });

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
      loader: async () => { await destination.promise; },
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
    await userEvent.click(screen.getByRole("button", { name: "Owner" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Other workspace" }));
    expect(screen.queryByLabelText("Email address")).toBeNull();
    await act(async () => switching.resolve(json({ message: "Try again" }, 503)));
    await screen.findByText("Try again");
    await userEvent.click(screen.getByRole("button", { name: "Owner" }));
    expect((await screen.findByRole("menuitemradio", { name: "My organization" })).getAttribute("aria-checked")).toBe("true");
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
    expect(screen.getByRole("button", { name: "Remove member" }).getAttribute("aria-busy")).toBe("false");
    expect(screen.getByText("member@example.com")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    await act(async () => invitation.resolve(json({ message: "Invitation failed" }, 503)));
    await screen.findByText("Invitation failed");
    expect((email as HTMLInputElement).value).toBe("invite@example.com");
    expect((invite as HTMLButtonElement).disabled).toBe(false);
    expect(invite.getAttribute("aria-busy")).toBe("false");
  });
});

it("retries only the read after an invitation succeeds but refreshing fails", async () => {
  let detailRequests = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const url = requestUrl(input);
    if (url.includes("get-session")) return json(session);
    if (url === "/v1/organizations") return json({ organizations: [organization] });
    if (init?.method === "POST") return json({ url: "http://localhost:3000/invitations?invitationId=created", emailSent: false });
    detailRequests += 1;
    return detailRequests === 2 ? json({ message: "Temporary outage" }, 503) : json(organization);
  });
  render(<OrganizationsPage t={await translator("organizations", "en")} locale="en" />);
  await userEvent.type(await screen.findByLabelText("Email address"), "new@example.com");
  await userEvent.click(screen.getByRole("button", { name: "Invite member" }));
  const message = await screen.findByText("Changes saved, but the latest data could not be loaded. Refresh to continue.");
  expect(message.closest(".org-invitations")).toBeTruthy();
  expect(screen.getByLabelText("Invitation link").closest(".org-invitations")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Invite member" }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Invite member" }) as HTMLButtonElement).disabled).toBe(false));
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect((screen.getByLabelText("Invitation link") as HTMLInputElement).value).toContain("invitationId=created");
  expect(detailRequests).toBe(3);
});


it.each([
  [null, "No organizations to manage"],
  ["org-1", "You can’t manage this organization"],
] as const)("shows member guidance without management access at %s", async (organizationId, heading) => {
  fetchMock.mockImplementation(async input => requestUrl(input).includes("get-session")
    ? json(session)
    : json({ organizations: [{ ...organization, role: "member" }] }));
  render(<VaultsPage organizationId={organizationId} openOrganization={vi.fn()} t={await translator("vaults", "en")} locale="en" />);
  await screen.findByRole("heading", { name: heading });
  expect(screen.queryByText("How to start syncing")).toBeNull();
  expect(screen.queryByRole("button", { name: "Create vault" })).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(false);
});

it("keeps an inaccessible vault URL until the user chooses an available organization", async () => {
  const open = vi.fn();
  fetchMock.mockImplementation(async (input) => requestUrl(input).includes("get-session")
    ? json(session)
    : json({ organizations: [organization] }));
  localStorage.setItem("synch.organization.user-1", organization.id);
  render(<VaultsPage organizationId="removed" openOrganization={open} t={await translator("vaults", "en")} locale="en" />);
  await screen.findByRole("heading", { name: "You can’t manage this organization" });
  expect(open).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(false);
  expect(screen.queryByRole("button", { name: "Create vault" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Owner" }));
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
    return json({ vaults: pluginCreatedVault ? [{ id: "v1", name: "From Obsidian", organizationId: "org-1", createdAt: "2026-01-01" }] : [] });
  });
  render(<VaultsPage organizationId="org-1" openOrganization={vi.fn()} t={await translator("vaults", "en")} locale="en" />);
  await screen.findByRole("heading", { name: "Start syncing your Obsidian vault" });
  expect(screen.getByRole("link", { name: "Get Synch for Obsidian" }).getAttribute("href")).toBe("https://community.obsidian.md/plugins/synch");
  expect(screen.getByRole("link", { name: "Already installed? Open Synch settings" }).getAttribute("href")).toBe("obsidian://synch-device-login");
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
])("resolves a legacy link %s with remembered organization %s", async (query, remembered, expected) => {
  history.replaceState(null, "", `/vaults${query}`);
  if (remembered) localStorage.setItem("synch.organization.user-1", remembered);
  const open = vi.fn();
  fetchMock.mockImplementation(async (input) => requestUrl(input).includes("get-session")
    ? json(session)
    : json({ organizations: [organization, { ...organization, id: "org-2" }] }));
  const t = await translator("vaults", "en");
  render(<VaultsPage organizationId={null} openOrganization={open} t={t} locale="en" />);
  await waitFor(() => expect(open).toHaveBeenCalledWith(expected, true));
  expect(fetchMock.mock.calls.some(([url]) => requestUrl(url).startsWith("/v1/vaults"))).toBe(false);
});
