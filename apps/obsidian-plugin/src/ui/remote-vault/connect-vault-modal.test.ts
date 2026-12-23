import { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { VaultKeyRequest } from "@synch/sync-client/remote";
import {
  buttonTexts,
  findLatestButton,
  getButtonComponents,
  getCreatedElementTexts,
  getCreatedElements,
  getExtraButtonComponents,
  getNotices,
  getOpenModals,
  getSettings,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { ConnectVaultFlow, type ConnectableVault } from "./connect-vault-flow";
import { openConnectVaultModal } from "./connect-vault-modal";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = (label: string) => findLatestButton(label)!;
const inlineError = (message: string) =>
  getCreatedElements().some(
    (element) => element.classes.includes("synch-modal-error") && element.text === message,
  );

function setup(status: "active" | "pending_key" = "active", hasOtherAdmin = true) {
  const item: ConnectableVault = {
    vault: {
      id: "vault",
      name: "Team notes",
      personal: false,
      canManage: false,
      status,
      shared: true,
      members: [],
    },
    organizationName: "Team",
    sharingEnabled: true,
    hasOtherAdmin,
  };
  const flow = {
    assertCurrentAccount: vi.fn(),
    list: vi.fn(async () => [item]),
    blockingReason: vi.fn(async (): Promise<string | null> => null),
    needsMergeWarning: vi.fn(async (): Promise<boolean> => false),
    localRequest: vi.fn(async (): Promise<VaultKeyRequest | null> => null),
    verificationCode: vi.fn(async () => "verified-local-code"),
    request: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
  };
  const open = () => openConnectVaultModal(new App(), flow as unknown as ConnectVaultFlow, null);
  async function selectTeamVault() {
    const result = open();
    await tick();
    await button("Team notes").click();
    return { result };
  }
  return { item, flow, open, selectTeamVault };
}

beforeEach(resetObsidianMocks);
afterEach(() => {
  vi.unstubAllGlobals();
  resetObsidianMocks();
});

describe("connect vault onboarding", () => {
  it.each(["click", "Enter"])(
    "shows a spinner during %s submission and clears it after failure",
    async (method) => {
      const { selectTeamVault, flow } = setup();
      let fail!: (error: Error) => void;
      flow.connect.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      );
      await selectTeamVault();
      const submitButton = button(t("vault.connect"));
      const submission =
        method === "click" ? submitButton.click() : getTextComponents().at(-1)!.pressKey("Enter");
      await tick();
      expect(submitButton.buttonEl.classes).toContain("mod-loading");
      expect(submitButton.buttonEl.ariaBusy).toBe("true");
      expect(submitButton.disabled).toBe(true);
      fail(new Error("Wrong password"));
      await submission;
      await tick();
      expect(submitButton.buttonEl.classes).not.toContain("mod-loading");
      expect(submitButton.buttonEl.ariaBusy).toBe("false");
      expect(submitButton.disabled).toBe(false);
      expect(inlineError("Wrong password")).toBe(true);
    },
  );

  it("offers password connection on older servers with truthful plan recovery notice", async () => {
    const { item, selectTeamVault } = setup("active", false);
    item.sharingEnabled = false;
    item.vault.personal = true;
    item.vault.shared = false;
    item.organizationName = "";
    const { result } = await selectTeamVault();
    expect(getTextComponents()).toHaveLength(1);
    expect(buttonTexts().slice(1)).toEqual([t("vault.allVaults"), t("vault.connect")]);
    expect(getCreatedElementTexts()).toContain(t("vault.recoveryUnavailablePlan"));
    getOpenModals().at(-1)?.close();
    await expect(result).resolves.toBe(false);
  });

  it("explains solo recovery limitation without offering recovery buttons when no other admin exists", async () => {
    const { selectTeamVault } = setup("active", false);
    const { result } = await selectTeamVault();
    expect(buttonTexts().slice(1)).toEqual([t("vault.allVaults"), t("vault.connect")]);
    expect(getCreatedElementTexts()).toContain(t("vault.recoveryUnavailableSolo"));
    getOpenModals().at(-1)?.close();
    await expect(result).resolves.toBe(false);
  });

  it("starts with a picker and no password or automatic selection", async () => {
    const { open, flow } = setup();
    void open();
    await tick();
    expect(getTextComponents()).toHaveLength(0);
    expect(flow.blockingReason).not.toHaveBeenCalled();
    expect(buttonTexts()).toEqual(["Team notes"]);
    await button("Team notes").click();
    expect(getTextComponents()).toHaveLength(1);
    expect(buttonTexts()).toEqual(["Team notes", t("vault.allVaults"), t("vault.connect")]);
    expect(flow.localRequest).not.toHaveBeenCalled();
    await button(t("vault.allVaults")).click();
    expect(getButtonComponents().at(-1)?.text).toBe("Team notes");
  });

  it("shows organizations and invitation labels, and connects on Enter", async () => {
    const { selectTeamVault, flow } = setup();
    const { result } = await selectTeamVault();
    expect(getCreatedElementTexts()).toContain("Team");
    await getTextComponents().at(-1)?.change("my password");
    await getTextComponents().at(-1)?.pressKey("Enter");
    expect(flow.connect).toHaveBeenCalledWith("vault", "my password", undefined);
    await expect(result).resolves.toBe(true);
  });

  it("shows connection errors inline and lets the user retry or cancel", async () => {
    const { selectTeamVault, flow } = setup();
    flow.connect.mockRejectedValueOnce(new Error("Wrong password"));
    const { result } = await selectTeamVault();
    await getTextComponents().at(-1)?.change("wrong");
    await button(t("vault.connect")).click();
    expect(inlineError("Wrong password")).toBe(true);
    getOpenModals().at(-1)?.close();
    await expect(result).resolves.toBe(false);
  });

  it("cannot cancel, change the selected vault, or submit twice while connecting", async () => {
    const { selectTeamVault, flow } = setup();
    let finish!: () => void;
    flow.connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = await selectTeamVault();
    const submit = button(t("vault.connect")).click();
    await tick();
    expect(button(t("vault.allVaults")).disabled).toBe(true);
    getOpenModals().at(-1)?.close();
    expect(getOpenModals()).toHaveLength(1);
    await button(t("vault.connect")).click();
    expect(flow.connect).toHaveBeenCalledOnce();
    finish();
    await submit;
    await expect(result).resolves.toBe(true);
  });

  it("guides pending access through request, verified code, approval, and personal password", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    const request = { status: "pending", expiresAt: Date.now() + 60_000 } as VaultKeyRequest;
    flow.request.mockImplementation(async () => {
      flow.localRequest.mockResolvedValue(request);
    });
    const { result } = await selectTeamVault();
    expect(getTextComponents()).toHaveLength(0);
    await button(t("sharing.request")).click();
    expect(flow.request).toHaveBeenCalledWith("vault");
    expect(getCreatedElementTexts()).toContain("verified-local-code");
    expect(getCreatedElementTexts()).toContain(t("sharing.waiting"));
    request.status = "approved";
    await button(t("vault.checkApproval")).click();
    const [password, confirm] = getTextComponents().slice(-2);
    const rules = getCreatedElements().filter((el) => el.classes.includes("synch-password-rule"));
    expect(rules).toHaveLength(7);
    await password?.change("my new password");
    await confirm?.change("my new password");
    await button(t("vault.saveAndConnect")).click();
    expect(flow.connect).toHaveBeenCalledWith("vault", "my new password", "my new password");
    await expect(result).resolves.toBe(true);
  });

  it("resumes an approved request when the picker is reopened", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    flow.localRequest.mockResolvedValue({
      status: "approved",
      expiresAt: Date.now() + 60_000,
    } as VaultKeyRequest);
    await selectTeamVault();
    expect(button(t("vault.saveAndConnect"))).toBeDefined();
    expect(flow.verificationCode).not.toHaveBeenCalled();
    expect(flow.request).not.toHaveBeenCalled();
  });

  it("offers explicit replacement when a saved request is missing on the server", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    flow.localRequest.mockRejectedValueOnce(new Error("Request not found"));
    await selectTeamVault();
    expect(inlineError("Request not found")).toBe(true);
    await button(t("sharing.restart")).click();
    expect(flow.request).toHaveBeenCalledWith("vault", true);
  });

  it("shows an empty-vault explanation without password or approval controls when blocked", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    flow.blockingReason.mockResolvedValue(t("vault.invitedNeedsEmpty"));
    await selectTeamVault();
    expect(getCreatedElementTexts()).toContain(t("vault.invitedNeedsEmpty"));
    expect(getTextComponents()).toHaveLength(0);
    expect(getButtonComponents().some((entry) => entry.text === t("sharing.request"))).toBe(false);
  });

  it("clears the loading hint when the initial list fails", async () => {
    const { open, flow } = setup();
    flow.list.mockRejectedValueOnce(new Error("offline"));
    void open();
    await tick();
    expect(inlineError("offline")).toBe(true);
    expect(getCreatedElements().some((element) => element.text === t("loading"))).toBe(false);
    expect(buttonTexts()).toEqual([]);
  });

  it("shows only the empty list explanation without picker actions or help", async () => {
    const { open, flow } = setup();
    flow.list.mockResolvedValue([]);
    void open();
    await tick();
    expect(getCreatedElementTexts()).toContain(t("vault.noVaults"));
    expect(getCreatedElements().some((element) => element.tag === "details")).toBe(false);
    expect(buttonTexts()).toEqual([]);
  });

  it("clears the selected row spinner and allows retry after a failed lookup", async () => {
    const { open, flow } = setup();
    void open();
    await tick();
    flow.list.mockRejectedValueOnce(new Error("offline"));
    const row = button("Team notes");
    const selection = row.click();
    expect(row.buttonEl.ariaBusy).toBe("true");
    expect(row.buttonEl.classes).toContain("mod-loading");
    await selection;
    expect(inlineError("offline")).toBe(true);
    expect(row.buttonEl.classes).not.toContain("mod-loading");
    await row.click();
    expect(getTextComponents()).toHaveLength(1);
  });

  it("does not reveal request codes or submit after the account changes", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    await selectTeamVault();
    flow.assertCurrentAccount.mockImplementation(() => {
      throw new Error(t("sharing.accountChanged"));
    });
    await button(t("sharing.request")).click();
    expect(flow.request).not.toHaveBeenCalled();
    expect(inlineError(t("sharing.accountChanged"))).toBe(true);
  });

  it("shows a merge and backup warning for non-empty personal vaults and blocks connect until confirmed", async () => {
    const { item, selectTeamVault, flow } = setup();
    item.vault.personal = true;
    item.vault.shared = false;
    flow.needsMergeWarning.mockResolvedValue(true);

    const { result } = await selectTeamVault();
    expect(getCreatedElementTexts()).toContain(t("vault.nonEmptyPersonalWarning"));

    const connectBtn = button(t("vault.connect"));
    expect(connectBtn.disabled).toBe(true);

    // Pressing Enter or clicking before confirming does not submit
    await getTextComponents().at(-1)?.change("my password");
    await getTextComponents().at(-1)?.pressKey("Enter");
    await connectBtn.click();
    expect(flow.connect).not.toHaveBeenCalled();

    // Toggling confirmation enables connect, and unchecking disables it again
    const confirmToggle = getToggleComponents().at(-1);
    expect(confirmToggle?.value).toBe(false);
    await confirmToggle?.change(true);
    expect(connectBtn.disabled).toBe(false);

    await confirmToggle?.change(false);
    expect(connectBtn.disabled).toBe(true);

    await confirmToggle?.change(true);
    await connectBtn.click();
    expect(flow.connect).toHaveBeenCalledWith("vault", "my password", undefined);
    await expect(result).resolves.toBe(true);
  });

  it("skips the merge warning when connecting a personal vault to an empty local vault", async () => {
    const { item, selectTeamVault, flow } = setup();
    item.vault.personal = true;
    item.vault.shared = false;
    flow.needsMergeWarning.mockResolvedValue(false);

    const { result } = await selectTeamVault();
    expect(getCreatedElementTexts()).not.toContain(t("vault.nonEmptyPersonalWarning"));
    expect(getToggleComponents()).toHaveLength(0);
    expect(button(t("vault.connect")).disabled).toBe(false);

    await getTextComponents().at(-1)?.change("my password");
    await button(t("vault.connect")).click();
    expect(flow.connect).toHaveBeenCalledWith("vault", "my password", undefined);
    await expect(result).resolves.toBe(true);
  });

  it("toggles password visibility and ARIA state in active and enrollment password forms", async () => {
    const { selectTeamVault, flow } = setup();
    await selectTeamVault();

    const activeInput = getTextComponents().at(-1)!;
    const activeToggle = getExtraButtonComponents().at(-1)!;
    expect(activeInput.inputEl.type).toBe("password");
    expect(activeToggle.icon).toBe("eye");
    expect(activeToggle.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");
    expect(activeToggle.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.showPassword"));

    await activeToggle.click();
    expect(activeInput.inputEl.type).toBe("text");
    expect(activeToggle.icon).toBe("eye-off");
    expect(activeToggle.extraSettingsEl.getAttribute("aria-pressed")).toBe("true");
    expect(activeToggle.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.hidePassword"));

    await activeToggle.click();
    expect(activeInput.inputEl.type).toBe("password");
    expect(activeToggle.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");

    getOpenModals().at(-1)?.close();
    resetObsidianMocks();

    const enrollment = setup("pending_key");
    enrollment.flow.localRequest.mockResolvedValue({
      status: "approved",
      expiresAt: Date.now() + 60_000,
    } as VaultKeyRequest);
    await enrollment.selectTeamVault();

    const [passwordInput, confirmInput] = getTextComponents().slice(-2);
    const [passwordToggle, confirmToggle] = getExtraButtonComponents().slice(-2);
    expect(passwordInput?.inputEl.type).toBe("password");
    expect(confirmInput?.inputEl.type).toBe("password");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");

    await confirmToggle?.click();
    expect(passwordInput?.inputEl.type).toBe("password");
    expect(confirmInput?.inputEl.type).toBe("text");
    expect(confirmToggle?.icon).toBe("eye-off");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("true");
    expect(flow.connect).not.toHaveBeenCalled();
  });

  it("renders a primary Create vault action in the empty state and hands off on click", async () => {
    const { flow } = setup();
    flow.list.mockResolvedValue([]);
    const onCreateVault = vi.fn();

    const result = openConnectVaultModal(
      new App(),
      flow as unknown as ConnectVaultFlow,
      null,
      onCreateVault,
    );
    await tick();

    expect(getCreatedElementTexts()).toContain(t("vault.noVaults"));
    const createButton = button(t("vault.create"));
    expect(createButton).toBeDefined();

    await createButton.click();
    expect(onCreateVault).toHaveBeenCalledOnce();
    await expect(result).resolves.toBe(false);
  });

  it("links password inputs to their Setting labels and renders an alert error region", async () => {
    const { selectTeamVault, flow } = setup("pending_key");
    flow.localRequest.mockResolvedValue({
      status: "approved",
      expiresAt: Date.now() + 60_000,
    } as VaultKeyRequest);
    await selectTeamVault();

    const [passwordInput, confirmInput] = getTextComponents().slice(-2);
    const settings = getSettings();
    const passwordSetting = settings.find((s) => s.nameEl.text === t("sharing.setPassword"))!;
    const confirmSetting = settings.find((s) => s.nameEl.text === t("vault.confirmPassword"))!;

    expect(passwordInput!.inputEl.getAttribute("aria-labelledby")).toBe(passwordSetting.nameEl.id);
    expect(confirmInput!.inputEl.getAttribute("aria-labelledby")).toBe(confirmSetting.nameEl.id);

    const errorEl = getCreatedElements().find((el) => el.classes.includes("synch-modal-error"))!;
    expect(errorEl.attributes.role).toBe("alert");
    expect(errorEl.attributes["aria-atomic"]).toBe("true");
  });

  it("shows a confirmation notice when copying the verification code succeeds", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { selectTeamVault, flow } = setup("pending_key");
    flow.localRequest.mockResolvedValue({
      status: "pending",
      expiresAt: Date.now() + 60_000,
    } as VaultKeyRequest);
    await selectTeamVault();

    await button(t("vault.copyCode")).click();

    expect(writeText).toHaveBeenCalledWith("verified-local-code");
    expect(getNotices()).toContainEqual({ message: t("vault.codeCopied"), timeout: undefined });
  });

  it("shows a fallback notice when copying the verification code fails or clipboard is unavailable", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("Permission denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { selectTeamVault, flow } = setup("pending_key");
    flow.localRequest.mockResolvedValue({
      status: "pending",
      expiresAt: Date.now() + 60_000,
    } as VaultKeyRequest);
    await selectTeamVault();

    await button(t("vault.copyCode")).click();
    expect(getNotices()).toContainEqual({ message: t("vault.codeCopyFailed"), timeout: undefined });

    vi.stubGlobal("navigator", {});
    await button(t("vault.copyCode")).click();
    expect(getNotices()).toHaveLength(2);
    expect(getNotices()[1]).toEqual({ message: t("vault.codeCopyFailed"), timeout: undefined });
  });
});
