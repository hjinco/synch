import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "./account-menu";
import { DeleteAccountDialog } from "./delete-account-dialog";
import { translator } from "../lib/i18n";
import { consumeDeletionNotice, resumeDeletion } from "../lib/account-deletion";
import { session, json, useFlowFetch } from "../pages/flow-fixtures";
import { AuthPage } from "../pages/auth";
import { VaultsPage } from "../pages/vaults";

const fetchMock = useFlowFetch();
const { user } = session;
const eligible = {
  userId: user.id,
  canDelete: true,
  requiresReauthentication: false,
  organizations: [],
  joinedOrganizationCount: 2,
};
const blocked = {
  ...eligible,
  canDelete: false,
  organizations: [
    {
      id: "studio",
      name: "My studio",
      vaultCount: 2,
      deletingVaultCount: 1,
      failedVaultCount: 0,
      otherMemberCount: 1,
      billingUrl: "https://synch.example/billing?organizationId=studio",
      subscription: {
        status: "active",
        cancelAtPeriodEnd: true,
        periodEnd: "2099-09-15T00:00:00Z",
      },
    },
  ],
};

afterEach(() => sessionStorage.clear());

async function menu(page: "organizations" | "vaults") {
  render(
    <AccountMenu
      t={await translator(page, "en")}
      locale="en"
      user={user}
      organizations={[]}
      selectedId={null}
      onSelect={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: `Account menu for ${user.name}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete account" }));
  return within(await screen.findByRole("dialog", { name: "Delete account" }));
}

async function dialog(locale = "en") {
  return render(
    <DeleteAccountDialog
      user={user}
      t={await translator("vaults", locale)}
      locale={locale}
      onClose={vi.fn()}
    />,
  );
}

function submit() {
  return screen.getByRole("button", { name: "Permanently delete account" }) as HTMLButtonElement;
}

describe("account deletion", () => {
  it.each(["vaults", "organizations"] as const)(
    "shows deletion requirements from the %s menu and rechecks them",
    async (page) => {
      fetchMock.mockResolvedValueOnce(json(blocked)).mockResolvedValueOnce(json(eligible));
      const modal = await menu(page);
      await modal.findByText("My studio");
      expect(modal.getByText(/2 remaining/)).toBeTruthy();
      expect(modal.getByText(/1 in progress/)).toBeTruthy();
      expect(modal.getByText(/2099/)).toBeTruthy();
      expect(modal.getByRole("link", { name: "Manage members" }).getAttribute("href")).toContain(
        "/organizations?lang=en&organizationId=studio",
      );
      expect(
        modal
          .getByRole("link", { name: "Manage vaults", description: "My studio" })
          .getAttribute("href"),
      ).toContain("/o/studio/vaults");
      expect(modal.getByRole("link", { name: "Manage billing" }).getAttribute("href")).toBe(
        blocked.organizations[0].billingUrl,
      );
      expect(submit().disabled).toBe(true);
      expect(screen.queryByRole("textbox")).toBeNull();
      await userEvent.click(modal.getByRole("button", { name: "Check again" }));
      await modal.findByRole("textbox", { description: user.email });
      expect(modal.getByText(/Their vaults will be preserved/)).toBeTruthy();
      expect(modal.getByText(/another member can open it/)).toBeTruthy();
      expect(modal.getByText(/Files stored on your devices won’t be deleted/)).toBeTruthy();
      await userEvent.click(modal.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("confirms the email, sends one deletion and displays the success notice once", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    fetchMock.mockResolvedValueOnce(json(eligible)).mockReturnValueOnce(pending);
    localStorage.setItem("synch.organization." + user.id, "old");
    const replace = vi.fn();
    vi.stubGlobal("location", { origin: location.origin, replace });
    const view = await dialog();
    const field = await screen.findByRole("textbox");
    await userEvent.type(field, "not-" + user.email);
    expect(submit().disabled).toBe(true);
    await userEvent.clear(field);
    await userEvent.type(field, user.email);
    expect(submit().disabled).toBe(false);
    await userEvent.click(submit());
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/v1/account",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ confirmUserId: user.id, confirmEmail: user.email }),
      }),
    );
    expect((field as HTMLInputElement).disabled).toBe(true);
    await act(async () => finish(new Response(null, { status: 204 })));
    expect(replace).toHaveBeenCalledWith("http://localhost:3000/signin?lang=en");
    expect(localStorage.getItem("synch.organization." + user.id)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    view.unmount();
    fetchMock.mockResolvedValueOnce(json(null));
    render(
      <AuthPage
        providers={{ google: true, github: true, oidc: null, emailAndPassword: true }}
        t={await translator("signin", "en")}
        locale="en"
        mode="signin"
        search=""
      />,
    );
    await screen.findByText("Your account has been deleted.");
    expect(consumeDeletionNotice()).toBe(false);
  });

  it("includes all pending and failed vaults and retains the locale on the billing link", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        ...blocked,
        organizations: [
          {
            ...blocked.organizations[0],
            deletingVaultCount: 5,
            failedVaultCount: 2,
            subscription: { status: "active", cancelAtPeriodEnd: false, periodEnd: null },
          },
        ],
      }),
    );
    await dialog("ko");
    await screen.findByText(/3개를 삭제 중/);
    expect(screen.getByText(/2개를 삭제하지 못했습니다/)).toBeTruthy();
    expect(screen.getByText(/구독을 해지하고/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "결제 관리" }).getAttribute("href")).toBe(
      "https://synch.example/ko/billing?organizationId=studio",
    );
  });

  it("rechecks billing when returning from management through browser history", async () => {
    fetchMock.mockResolvedValueOnce(json(blocked)).mockResolvedValueOnce(json(eligible));
    await dialog();
    await screen.findByRole("link", { name: "Manage billing" });
    fireEvent(window, new PageTransitionEvent("pageshow"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    await screen.findByRole("textbox");
    expect(screen.queryByRole("link", { name: "Manage billing" })).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discards a typed confirmation restored from browser history", async () => {
    fetchMock.mockImplementation(async () => json(eligible));
    await dialog();
    await userEvent.type(await screen.findByRole("textbox"), user.email);
    expect(submit().disabled).toBe(false);
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    expect(((await screen.findByRole("textbox")) as HTMLInputElement).value).toBe("");
    expect(submit().disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("restores cancellation controls after navigating back from sign-in", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: location.origin,
      href: location.origin + "/organizations",
      assign,
    });
    fetchMock
      .mockResolvedValueOnce(
        json({ ...eligible, canDelete: false, requiresReauthentication: true }),
      )
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(eligible));
    await dialog();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(assign).toHaveBeenCalledOnce();
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    await screen.findByRole("textbox");
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not show another account's requirements if the session changed before opening", async () => {
    fetchMock.mockResolvedValueOnce(json({ ...blocked, userId: "other" }));
    const reload = vi.fn();
    vi.stubGlobal("location", { origin: location.origin, reload });
    await dialog();
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.queryByText("My studio")).toBeNull();
    expect(submit().disabled).toBe(true);
  });

  it("keeps the confirmation cleared while rechecking the session after a conflict", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    fetchMock
      .mockResolvedValueOnce(json(eligible))
      .mockResolvedValueOnce(json({}, 409))
      .mockReturnValueOnce(pending);
    const reload = vi.fn();
    vi.stubGlobal("location", { origin: location.origin, reload });
    await dialog();
    await userEvent.type(await screen.findByRole("textbox"), user.email);
    await userEvent.click(submit());
    await screen.findByText("Checking your account…");
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    await act(async () => finish(json({ ...eligible, userId: "other" })));
    expect(reload).toHaveBeenCalledOnce();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(submit().disabled).toBe(true);
  });

  it("never reports success when a redirect returns an HTML page instead of deletion confirmation", async () => {
    const replace = vi.fn();
    vi.stubGlobal("location", { origin: location.origin, replace });
    fetchMock
      .mockResolvedValueOnce(json({ ...eligible, joinedOrganizationCount: 0 }))
      .mockResolvedValueOnce(new Response("<html>Sign in</html>"));
    await dialog();
    await userEvent.type(await screen.findByRole("textbox"), user.email);
    expect(screen.queryByText(/another member can open it/)).toBeNull();
    await userEvent.click(submit());
    await screen.findByText(/Couldn’t confirm account deletion/);
    expect(replace).not.toHaveBeenCalled();
    expect(consumeDeletionNotice()).toBe(false);
  });

  it("clears the confirmation when a new blocker prevents deletion", async () => {
    fetchMock
      .mockResolvedValueOnce(json(eligible))
      .mockResolvedValueOnce(json({}, 409))
      .mockResolvedValueOnce(json(blocked));
    await dialog();
    await userEvent.type(await screen.findByRole("textbox"), user.email);
    await userEvent.click(submit());
    await screen.findByText("My studio");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("requires a fresh sign-in if the login expires during confirmation", async () => {
    fetchMock
      .mockResolvedValueOnce(json(eligible))
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({}));
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: location.origin,
      href: location.origin + "/organizations",
      assign,
    });
    await dialog();
    await userEvent.type(await screen.findByRole("textbox"), user.email);
    await userEvent.click(submit());
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/v1/auth/sign-out",
      expect.objectContaining({ method: "POST" }),
    );
    expect(assign).toHaveBeenCalledWith(
      "http://localhost:3000/signin?lang=en&return_to=http%3A%2F%2Flocalhost%3A3000%2Forganizations",
    );
    expect(resumeDeletion("different")).toBe(false);
    expect(resumeDeletion(user.id)).toBe(false);
  });

  it("resumes the flow after an expired session on the initial check", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", {
      origin: location.origin,
      href: location.origin + "/organizations",
      assign,
    });
    fetchMock.mockResolvedValueOnce(json({}, 401));
    await dialog("ko");
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "http://localhost:3000/signin?lang=ko&return_to=http%3A%2F%2Flocalhost%3A3000%2Forganizations",
      ),
    );
    expect(resumeDeletion(user.id)).toBe(true);
    expect(resumeDeletion(user.id)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("suspends background vault requests during confirmation and restores them on Escape", async () => {
    sessionStorage.setItem("synch.resumeAccountDeletion", user.id);
    fetchMock
      .mockResolvedValueOnce(json(session))
      .mockResolvedValueOnce(json({ organizations: [] }))
      .mockResolvedValueOnce(json(eligible))
      .mockResolvedValueOnce(json({ organizations: [] }));
    render(
      <VaultsPage
        organizationId={null}
        openOrganization={vi.fn()}
        t={await translator("vaults", "en")}
        locale="en"
      />,
    );
    await screen.findByRole("textbox");
    fireEvent.focus(window);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.focus(window);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(fetchMock.mock.calls[3][0]).toBe("/v1/organizations");
  });

  it("reopens for the returning user without retaining the confirmation", async () => {
    sessionStorage.setItem("synch.resumeAccountDeletion", user.id);
    fetchMock.mockResolvedValueOnce(json(eligible));
    render(
      <AccountMenu
        t={await translator("vaults", "ko")}
        locale="ko"
        user={user}
        organizations={[]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    await screen.findByRole("dialog", { name: "회원 탈퇴" });
    expect(((await screen.findByRole("textbox")) as HTMLInputElement).value).toBe("");
    expect(
      (screen.getByRole("button", { name: "계정 영구 삭제" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("exposes scoped account menu trigger labels with display name, email, and signed-in fallbacks", async () => {
    const t = await translator("vaults", "en");
    const { rerender } = render(
      <AccountMenu
        t={t}
        locale="en"
        user={user}
        organizations={[]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Account menu for Owner" })).toBeTruthy();

    rerender(
      <AccountMenu
        t={t}
        locale="en"
        user={{ ...user, name: "" }}
        organizations={[]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Account menu for owner@example.com" })).toBeTruthy();

    rerender(
      <AccountMenu
        t={t}
        locale="en"
        user={{ ...user, name: "", email: "" }}
        organizations={[]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Account menu for Signed in" })).toBeTruthy();
  });

  it("offers retry on failed status reads and cancels a pending read on close", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 503)).mockReturnValueOnce(new Promise(() => {}));
    const view = await dialog();
    await userEvent.click(await screen.findByRole("button", { name: "Check again" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    view.unmount();
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });
});
