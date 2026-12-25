import { App } from "obsidian";
import { beforeEach, expect, it, vi } from "bun:test";
import type { RemoteVaultSession, SharingManager, SharingVault, VaultKeyRequest } from "@synch/sync-client/remote";
import {
  buttonTexts,
  findLatestButton,
  getCreatedElementTexts,
  getCreatedElements,
  getNotices,
  getSettings,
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
