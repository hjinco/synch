import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type {
  RemoteVaultSession,
  SharingInvitation,
  SharingManager,
  SharingOrganization,
  SharingOrganizationMember,
  SharingVault,
  VaultKeyRequest,
} from "@synch/sync-client/remote";
import {
  buttonTexts,
  findLatestButton,
  getCreatedElementTexts,
  getCreatedElements,
  getDropdownComponents,
  getNotices,
  getSettings,
  getSettingDescriptions,
  getSettingNames,
  getTextComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { SharingModal } from "./sharing-modal";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const request: VaultKeyRequest = {
  id: "request", vaultId: "vault", userId: "me", accessVersion: 1,
  publicKey: "server-key", purpose: "enrollment", status: "approved",
  envelopeJson: null, approvedBy: "admin", createdAt: 1, expiresAt: 2,
};
function setup(connected = true) {
  const vault: SharingVault = {
    id: "vault", name: "test", personal: false, canManage: true,
    status: "active", shared: true, members: [],
  };
  const organization = { name: "Team", sharing: { enabled: true }, vaults: [vault] };
  const manager = {
    userId: "me",
    client: {
      organizations: vi.fn(async () => [organization]),
      requests: vi.fn(async (_vaultId: string): Promise<VaultKeyRequest[]> => []),
    },
    localRequest: vi.fn(async (): Promise<VaultKeyRequest | null> => null),
    recipientVerificationCode: vi.fn(async () => "verified-local-code"),
    approve: vi.fn(async () => {}),
  };
  const modal = new SharingModal(new App(), manager as unknown as SharingManager, () => connected ? { summary: { vaultId: vault.id }, remoteVaultKey: new Uint8Array(32) } as RemoteVaultSession : null, () => true, vi.fn());
  return { organization, manager, modal, disconnect: () => { connected = false; } };
}
beforeEach(resetObsidianMocks);

it("shows approval and refresh spinners until their requests complete", async () => {
  const { manager, modal } = setup();
  manager.client.requests.mockResolvedValue([{ ...request, userId: "member", status: "pending" }]);
  let finishApproval!: () => void;
  manager.approve.mockImplementation(() => new Promise((resolve) => { finishApproval = resolve; }));
  modal.open();
  await tick();
  const approve = findLatestButton(t("sharing.approve"))!;
  const approval = approve.click();
  expect(approve.disabled).toBe(true);
  expect(approve.buttonEl.classes).toContain("mod-loading");
  expect(approve.buttonEl.ariaBusy).toBe("true");
  expect(getNotices()).toHaveLength(0);
  let finishRefresh!: () => void;
  manager.client.organizations.mockImplementation(() => new Promise((resolve) => {
    finishRefresh = () => resolve([]);
  }));
  finishApproval();
  await tick();
  expect(getNotices()).toEqual([{
    message: t("sharing.approved", { member: "member", vault: "test" }),
    timeout: 6000,
  }]);
  const refresh = findLatestButton(t("sharing.refresh"))!;
  expect(refresh.disabled).toBe(true);
  expect(refresh.buttonEl.classes).toContain("mod-loading");
  expect(refresh.buttonEl.ariaBusy).toBe("true");
  await refresh.click();
  expect(manager.client.organizations).toHaveBeenCalledTimes(2);
  finishRefresh();
  await approval;
  expect(approve.buttonEl.ariaBusy).toBe("false");
  expect(refresh.disabled).toBe(false);
  expect(refresh.buttonEl.classes).not.toContain("mod-loading");
  expect(refresh.buttonEl.ariaBusy).toBe("false");
});

it("reports approval failures without a success notification", async () => {
  const { manager, modal } = setup();
  manager.client.requests.mockResolvedValue([{ ...request, userId: "member", status: "pending" }]);
  manager.approve.mockRejectedValue(new Error("Invalid verification code"));
  modal.open();
  await tick();
  await findLatestButton(t("sharing.approve"))!.click();
  await tick();
  expect(getNotices()).toEqual([{ message: "Invalid verification code", timeout: 10000 }]);
});

it("shows connection status and an empty state without tabs", async () => {
  const { modal } = setup();
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain(t("sharing.noRequests"));
  expect(getCreatedElementTexts()).toContain(t("sharing.connected"));
  const tabs = getCreatedElements().filter(element => element.attributes.role === "tab");
  expect(tabs).toHaveLength(0);
});

it("leaves personal requests and password setup to Connect vault", async () => {
  const { manager, modal } = setup();
  manager.client.requests.mockResolvedValue([request]);
  modal.open();
  await tick();
  expect(manager.recipientVerificationCode).not.toHaveBeenCalled();
  expect(getTextComponents()).toHaveLength(0);
  expect(buttonTexts()).not.toContain(t("sharing.restart"));
  expect(buttonTexts()).not.toContain(t("sharing.save"));
});

it("does not offer password recovery approval to administrators", async () => {
  const { manager, modal } = setup();
  manager.client.requests.mockResolvedValue([{ ...request, userId: "member", status: "pending", purpose: "recovery" }]);
  modal.open();
  await tick();
  expect(getTextComponents()).toHaveLength(0);
  expect(buttonTexts()).not.toContain(t("sharing.approve"));
  expect(getCreatedElementTexts()).toContain(t("sharing.noRequests"));
});

it("keeps member approval available to connected administrators", async () => {
  const { manager, modal } = setup();
  manager.client.requests.mockResolvedValue([{ ...request, userId: "member", status: "pending" }]);
  modal.open();
  await tick();
  const codeInput = getTextComponents()[0]!;
  const approvalSetting = getSettings().find((s) => s.descEl.text === t("sharing.approveHelp"))!;
  expect(getTextComponents().map(input => input.placeholder)).toEqual([t("sharing.code")]);
  expect(codeInput.inputEl.getAttribute("aria-label")).toBe(t("sharing.code"));
  expect(codeInput.inputEl.getAttribute("aria-labelledby")).toBeNull();
  expect(codeInput.inputEl.getAttribute("aria-describedby")).toBe(approvalSetting.descEl.id);
  expect(buttonTexts()).toContain(t("sharing.approve"));
  expect(getCreatedElementTexts()).not.toContain(t("sharing.noRequests"));
});

it("directs invited users to Connect vault without password or request controls", async () => {
  const { organization, manager, modal } = setup();
  organization.vaults[0]!.status = "pending_key";
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain(t("sharing.connectToSetUp"));
  expect(getTextComponents()).toHaveLength(0);
  expect(buttonTexts()).not.toContain(t("sharing.request"));
  expect(manager.client.requests).not.toHaveBeenCalled();
  expect(manager.localRequest).not.toHaveBeenCalled();
});

it("explains unavailable sharing without querying requests", async () => {
  const { organization, manager, modal } = setup();
  organization.sharing.enabled = false;
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain(t("sharing.suspended"));
  expect(manager.client.requests).not.toHaveBeenCalled();
});

it("explains an empty organization list", async () => {
  const { manager, modal } = setup();
  manager.client.organizations.mockResolvedValue([]);
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain(t("sharing.unavailable"));
});

it("only lists and fetches requests for the connected vault across organizations", async () => {
  const { manager, organization, modal } = setup();
  const other = { ...organization.vaults[0]!, id: "other", name: "Other" };
  manager.client.organizations.mockResolvedValue([
    { ...organization, name: "Other team", vaults: [other] },
    { ...organization, vaults: [{ ...other, id: "invited", status: "pending_key" }, ...organization.vaults] },
  ]);
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain("test");
  expect(getCreatedElementTexts()).not.toContain("Other");
  expect(getCreatedElementTexts()).not.toContain("Other team");
  expect(manager.client.requests.mock.calls).toEqual([["vault"]]);
});

it("skips sharing lookups without a connection", async () => {
  const { manager, modal } = setup(false);
  modal.open();
  await tick();
  expect(getCreatedElementTexts()).toContain(t("sharing.notConnected"));
  expect(manager.client.organizations).not.toHaveBeenCalled();
  expect(manager.client.requests).not.toHaveBeenCalled();
});

it("does not approve a request after disconnecting", async () => {
  const { manager, modal, disconnect } = setup();
  manager.client.requests.mockResolvedValue([{ ...request, userId: "member", status: "pending" }]);
  modal.open();
  await tick();
  disconnect();
  await findLatestButton(t("sharing.approve"))!.click();
  expect(manager.approve).not.toHaveBeenCalled();
});

describe("in-plugin sharing upsell, restore, invites, and members", () => {
  function setupManaged(options: {
    connected?: boolean;
    role?: "owner" | "admin" | "member";
    sharingEnabled?: boolean;
    memberLimit?: number;
    shared?: boolean;
    billingUrl?: string | null;
    members?: SharingOrganizationMember[];
    invitations?: SharingInvitation[];
    vaultStatus?: "active" | "pending_key";
  } = {}) {
    const members: SharingOrganizationMember[] = options.members ?? [
      { id: "me", name: "Alex", email: "alex@acme.io", role: options.role ?? "owner" },
      { id: "u2", name: "Sam", email: "sam@acme.io", role: "member" },
    ];
    const invitations: SharingInvitation[] = options.invitations ?? [
      {
        id: "inv-1",
        organizationId: "org-1",
        email: "jordan@acme.io",
        role: "member",
        status: "pending",
        expiresAt: "2026-12-22T00:00:00.000Z",
        createdAt: "2026-12-20T00:00:00.000Z",
        inviterId: "me",
      },
    ];
    const vault: SharingVault = {
      id: "vault-1",
      name: "Product Notes",
      personal: false,
      canManage: (options.role ?? "owner") !== "member",
      status: options.vaultStatus ?? "active",
      shared: options.shared ?? true,
      members: [
        { userId: "me", name: "Alex", email: "alex@acme.io", canManage: true, status: "active" },
        { userId: "u2", name: "Sam", email: "sam@acme.io", canManage: false, status: "pending_key" },
      ],
    };
    const organization: SharingOrganization = {
      id: "org-1",
      name: "Acme Workspace",
      role: options.role ?? "owner",
      billingUrl: options.billingUrl === undefined ? "https://synch.run/billing?organizationId=org-1" : options.billingUrl,
      sharing: {
        enabled: options.sharingEnabled ?? true,
        memberLimit: options.memberLimit ?? 3,
      },
      members,
      invitations,
      vaults: [vault],
    };
    const manager = {
      userId: "me",
      client: {
        organizations: vi.fn(async () => [organization]),
        requests: vi.fn(async (): Promise<VaultKeyRequest[]> => []),
        inviteMember: vi.fn(async () => ({
          id: "inv-2",
          url: "https://synch.run/invitations?invitationId=inv-2",
          emailSent: true,
        })),
        resendInvitation: vi.fn(async () => ({
          id: "inv-1",
          url: "https://synch.run/invitations?invitationId=inv-1",
          emailSent: true,
        })),
        cancelInvitation: vi.fn(async () => {}),
        removeMember: vi.fn(async () => ({ pending: false })),
      },
      localRequest: vi.fn(async (): Promise<VaultKeyRequest | null> => null),
      recipientVerificationCode: vi.fn(async () => "verified-local-code"),
      approve: vi.fn(async () => {}),
    };
    const openOrganizations = vi.fn();
    const openBilling = vi.fn();
    const modal = new SharingModal(
      new App(),
      manager as unknown as SharingManager,
      () =>
        (options.connected ?? true)
          ? ({ summary: { vaultId: vault.id }, remoteVaultKey: new Uint8Array(32) } as RemoteVaultSession)
          : null,
      () => true,
      openOrganizations,
      openBilling,
    );
    return { organization, manager, modal, openOrganizations, openBilling };
  }

  it("shows Upgrade to Sync Plus CTA for unshared vaults when sharing is disabled", async () => {
    const { modal, manager, openBilling } = setupManaged({
      sharingEnabled: false,
      shared: false,
    });
    modal.open();
    await tick();

    expect(getCreatedElementTexts()).toContain(t("sharing.upgradeTitle"));
    expect(getCreatedElementTexts()).toContain(t("sharing.upgradeBody"));
    expect(manager.client.requests).not.toHaveBeenCalled();

    const upgradeButton = findLatestButton(t("sharing.upgradeCta"));
    expect(upgradeButton).toBeDefined();
    await upgradeButton!.click();
    expect(openBilling).toHaveBeenCalledWith("https://synch.run/billing?organizationId=org-1", false);
  });

  it("shows paused-sharing banner and Restore sharing CTA for lapsed Plus owners", async () => {
    const { modal, openBilling } = setupManaged({
      sharingEnabled: false,
      shared: true,
      billingUrl: null,
    });
    modal.open();
    await tick();

    expect(getCreatedElementTexts()).toContain(t("sharing.pausedTitle"));
    expect(getCreatedElementTexts()).toContain(t("sharing.suspended"));

    const restoreButton = findLatestButton(t("sharing.restoreCta"));
    expect(restoreButton).toBeDefined();
    await restoreButton!.click();
    expect(openBilling).toHaveBeenCalledWith(null, true);
  });

  it("invites a collaborator by email and refreshes organization state", async () => {
    const { modal, manager } = setupManaged({ role: "owner" });
    modal.open();
    await tick();

    expect(getCreatedElementTexts()).toContain(t("sharing.seatsUsed", { used: 2, limit: 3 }));
    const roleDropdown = getDropdownComponents().at(-1)!;
    expect([...roleDropdown.options.keys()]).toEqual(["member", "admin"]);

    const emailInput = getTextComponents().find((input) => input.placeholder === t("sharing.invitePlaceholder"))!;
    await emailInput.change("new@acme.io");
    await roleDropdown.change("admin");
    await findLatestButton(t("sharing.sendInvite"))!.click();
    await tick();

    expect(manager.client.inviteMember).toHaveBeenCalledWith("org-1", "new@acme.io", "admin");
    expect(manager.client.organizations).toHaveBeenCalledTimes(2);
    expect(getNotices()).toEqual([
      { message: t("sharing.inviteSent", { email: "new@acme.io" }), timeout: 6000 },
    ]);
  });

  it("displays fallback invite link with Copy link button when emailSent is false", async () => {
    const { modal, manager } = setupManaged({ role: "owner" });
    const inviteUrl = "https://synch.run/invitations?invitationId=inv-fallback";
    manager.client.inviteMember.mockResolvedValue({
      id: "inv-fallback",
      url: inviteUrl,
      emailSent: false,
    });
    const writeText = vi.fn(async () => {});
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    try {
      modal.open();
      await tick();

      const emailInput = getTextComponents().find((input) => input.placeholder === t("sharing.invitePlaceholder"))!;
      await emailInput.change("teammate@acme.io");
      await findLatestButton(t("sharing.sendInvite"))!.click();
      await tick();

      expect(getTextComponents().some((input) => input.value === inviteUrl)).toBe(true);
      const copyButton = findLatestButton(t("sharing.copyLink"));
      expect(copyButton).toBeDefined();
      await copyButton!.click();
      await tick();

      expect(writeText).toHaveBeenCalledWith(inviteUrl);
      expect(getNotices().some((notice) => notice.message === t("sharing.linkCopied"))).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNavigator,
        configurable: true,
      });
    }
  });

  it("resends and cancels pending invitations", async () => {
    const { modal, manager } = setupManaged({ role: "owner" });
    modal.open();
    await tick();

    expect(getSettingNames()).toContain("jordan@acme.io · Member");

    await findLatestButton(t("sharing.resend"))!.click();
    await tick();
    expect(manager.client.resendInvitation).toHaveBeenCalledWith("org-1", "inv-1");
    expect(getNotices().some((notice) => notice.message === t("sharing.inviteResent", { email: "jordan@acme.io" }))).toBe(true);

    await findLatestButton(t("sharing.cancelInvite"))!.click();
    await tick();
    expect(manager.client.cancelInvitation).toHaveBeenCalledWith("org-1", "inv-1");
    expect(getNotices().some((notice) => notice.message === t("sharing.inviteCanceled", { email: "jordan@acme.io" }))).toBe(true);
  });

  it("lists members with role and enrollment status and confirms before removing", async () => {
    const { modal, manager } = setupManaged({ role: "owner" });
    modal.open();
    await tick();

    expect(getSettingNames()).toContain("alex@acme.io");
    expect(getSettingNames()).toContain("sam@acme.io");
    expect(getSettingDescriptions()).toContain("Owner · Active");
    expect(getSettingDescriptions()).toContain("Member · Key approval needed");
    // Only Sam is removable (Alex is owner/self).
    expect(buttonTexts().filter((text) => text === t("sharing.remove"))).toHaveLength(1);

    const removeClick = findLatestButton(t("sharing.remove"))!.click();
    await tick();
    // ConfirmModal is now open with Remove confirmation button.
    const confirmRemove = findLatestButton(t("sharing.remove"))!;
    await confirmRemove.click();
    await removeClick;
    await tick();

    expect(manager.client.removeMember).toHaveBeenCalledWith("org-1", "u2");
    expect(getNotices().some((notice) => notice.message === t("sharing.memberRemoved", { member: "sam@acme.io" }))).toBe(true);
  });

  it("restricts admins from inviting admins or removing other admins", async () => {
    const { modal } = setupManaged({
      role: "admin",
      memberLimit: 0,
      members: [
        { id: "owner-1", name: "Owner", email: "owner@acme.io", role: "owner" },
        { id: "me", name: "Admin", email: "admin@acme.io", role: "admin" },
        { id: "admin-2", name: "Admin 2", email: "admin2@acme.io", role: "admin" },
        { id: "u2", name: "Sam", email: "sam@acme.io", role: "member" },
      ],
    });
    modal.open();
    await tick();

    expect(getCreatedElementTexts()).toContain(t("sharing.seatsUnlimited", { used: 4 }));
    const roleDropdown = getDropdownComponents().at(-1)!;
    expect([...roleDropdown.options.keys()]).toEqual(["member"]);
    // Only the regular member Sam is removable by an admin.
    expect(buttonTexts().filter((text) => text === t("sharing.remove"))).toHaveLength(1);
  });

  it("surfaces member limit errors via Notice without locking the modal", async () => {
    const { modal, manager } = setupManaged({ role: "owner" });
    manager.client.inviteMember.mockRejectedValue(
      new Error("Member limit reached, or this person is already a member or invited"),
    );
    modal.open();
    await tick();

    const emailInput = getTextComponents().find((input) => input.placeholder === t("sharing.invitePlaceholder"))!;
    await emailInput.change("extra@acme.io");
    await findLatestButton(t("sharing.sendInvite"))!.click();
    await tick();

    expect(getNotices()).toEqual([
      {
        message: "Member limit reached, or this person is already a member or invited",
        timeout: 10000,
      },
    ]);
    expect(findLatestButton(t("sharing.sendInvite"))!.disabled).toBe(false);
    expect(findLatestButton(t("sharing.refresh"))!.disabled).toBe(false);
  });

  it("hides admin invite and removal controls for non-manager members", async () => {
    const { modal } = setupManaged({ role: "member" });
    modal.open();
    await tick();

    expect(getCreatedElementTexts()).toContain(t("sharing.connected"));
    expect(buttonTexts()).not.toContain(t("sharing.sendInvite"));
    expect(buttonTexts()).not.toContain(t("sharing.remove"));
    expect(buttonTexts()).not.toContain(t("sharing.resend"));
    expect(buttonTexts()).not.toContain(t("sharing.cancelInvite"));
  });
});
