import { jsonBody, requestUrl } from "./fetch-test-helpers";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import type { Translator } from "../lib/i18n";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VaultsPage } from "./vaults";
import {
  ChangeVaultPasswordDialog,
  CreateVaultDialog,
  DeleteVaultDialog,
} from "../components/vault-dialogs";
import { translator } from "../lib/i18n";
import { session, organization, json, useFlowFetch } from "./flow-fixtures";
import { evaluateVaultPasswordRules } from "../../../../../packages/vault-crypto/src/password-policy";

const fetchMock = useFlowFetch();

const cryptoMock = vi.hoisted(() => ({
  evaluateVaultPasswordRules: vi.fn(),
  validateVaultPassword: vi.fn(),
  createPasswordWrappedRemoteVaultKey: vi.fn(),
  unwrapRemoteVaultKeyWithPassword: vi.fn(),
  wrapRemoteVaultKeyWithPassword: vi.fn(),
}));
vi.mock("../../vendor/vault-crypto.js", () => cryptoMock);
beforeEach(() => {
  cryptoMock.evaluateVaultPasswordRules
    .mockReset()
    .mockImplementation(evaluateVaultPasswordRules);
  cryptoMock.validateVaultPassword.mockReset().mockReturnValue({ ok: true });
  cryptoMock.createPasswordWrappedRemoteVaultKey.mockReset();
  cryptoMock.unwrapRemoteVaultKeyWithPassword.mockReset();
  cryptoMock.wrapRemoteVaultKeyWithPassword.mockReset();
});

function SwitchingVaults({ t }: { t: Translator<"vaults"> }) {
  const [id, setId] = useState("org-1");
  return <VaultsPage key={id} organizationId={id} openOrganization={setId} t={t} locale="en" />;
}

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
    const changePasswordItem = await screen.findByRole("menuitem", { name: "Change vault password" });
    await waitFor(() => expect(document.activeElement).toBe(changePasswordItem));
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

  it("shows visibility toggles, live seven-rule checklist, and solo warning in CreateVaultDialog", async () => {
    render(
      <CreateVaultDialog
        organizationId="org-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={() => {}}
      />,
    );
    const user = userEvent.setup();
    const passwordInput = screen.getByLabelText("Vault password") as HTMLInputElement;
    const confirmInput = screen.getByLabelText("Confirm vault password") as HTMLInputElement;
    const rulesList = screen.getByRole("list", { name: "Password requirements" });
    const ruleItems = within(rulesList).getAllByRole("listitem");

    expect(ruleItems).toHaveLength(7);
    expect(passwordInput.type).toBe("password");
    expect(confirmInput.type).toBe("password");
    expect(
      screen.getByText(/Solo vault: If you forget this password, it cannot be reset/),
    ).toBeTruthy();

    const toggles = screen.getAllByRole("button", { name: "Show password" });
    expect(toggles).toHaveLength(2);
    await user.click(toggles[0]);
    expect(passwordInput.type).toBe("text");
    expect(screen.getByRole("button", { name: "Hide password" }).getAttribute("aria-pressed")).toBe("true");

    await user.type(passwordInput, "short");
    await waitFor(() => {
      expect(rulesList.querySelector('[data-rule="min_length"]')?.getAttribute("data-passed")).toBe("false");
      expect(rulesList.querySelector('[data-rule="required"]')?.getAttribute("data-passed")).toBe("true");
    });

    await user.clear(passwordInput);
    await user.type(passwordInput, "cedar-river-49-lamp");
    await waitFor(() => {
      for (const item of within(rulesList).getAllByRole("listitem")) {
        expect(item.getAttribute("data-passed")).toBe("true");
      }
    });
  });

  it("rotates an existing vault password without replacing the vault key and zeroes the buffer", async () => {
    const existingEnvelope = { version: 2, keyVersion: 1, wrap: { ciphertext: "old" } };
    const rewrappedEnvelope = { version: 2, keyVersion: 1, wrap: { ciphertext: "new" } };
    const rawKey = new Uint8Array([9, 8, 7]);
    cryptoMock.unwrapRemoteVaultKeyWithPassword.mockResolvedValue(rawKey);
    cryptoMock.wrapRemoteVaultKeyWithPassword.mockResolvedValue(rewrappedEnvelope);
    fetchMock
      .mockResolvedValueOnce(
        json({
          vault: { id: "vault-1", activeKeyVersion: 1 },
          wrappers: [
            {
              id: "wrap-1",
              keyVersion: 1,
              kind: "password",
              userId: "user-1",
              envelope: existingEnvelope,
              revokedAt: null,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(json({ wrapper: { id: "wrap-2" } }));

    const success = vi.fn();
    render(
      <ChangeVaultPasswordDialog
        vault={{
          id: "vault-1",
          name: "Personal",
          organizationId: "org-1",
          createdAt: "2026-01-01",
        }}
        userId="user-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={success}
      />,
    );

    const user = userEvent.setup();
    expect(screen.getAllByRole("button", { name: "Show password" })).toHaveLength(3);
    expect(within(screen.getByRole("list", { name: "Password requirements" })).getAllByRole("listitem")).toHaveLength(7);

    await user.type(screen.getByLabelText("Current password"), "old-vault-passphrase");
    await user.type(screen.getByLabelText("New vault password"), "cedar-river-49-lamp");
    await user.type(screen.getByLabelText("Confirm new password"), "cedar-river-49-lamp");
    await user.click(screen.getByRole("button", { name: "Update password" }));

    await waitFor(() => expect(success).toHaveBeenCalledWith("Personal"));
    expect(cryptoMock.unwrapRemoteVaultKeyWithPassword).toHaveBeenCalledWith(
      "old-vault-passphrase",
      existingEnvelope,
      { vaultId: "vault-1", userId: "user-1" },
    );
    expect(cryptoMock.wrapRemoteVaultKeyWithPassword).toHaveBeenCalledWith(
      "cedar-river-49-lamp",
      rawKey,
      { binding: { vaultId: "vault-1", userId: "user-1" } },
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestUrl(fetchMock.mock.calls[0][0])).toBe("/v1/vaults/vault-1/bootstrap");
    expect(requestUrl(fetchMock.mock.calls[1][0])).toBe("/v1/vaults/vault-1/password-wrapper");
    expect(fetchMock.mock.calls[1][1]?.method).toBe("PUT");
    expect(jsonBody(fetchMock.mock.calls[1][1]?.body)).toEqual({
      envelope: rewrappedEnvelope,
    });
    expect([...rawKey]).toEqual([0, 0, 0]);
  });

  it("reports an incorrect current password during rotation without uploading", async () => {
    const existingEnvelope = { version: 2, keyVersion: 1, wrap: { ciphertext: "old" } };
    cryptoMock.unwrapRemoteVaultKeyWithPassword.mockRejectedValue(
      new DOMException("Decryption failed", "OperationError"),
    );
    fetchMock.mockResolvedValueOnce(
      json({
        vault: { id: "vault-1", activeKeyVersion: 1 },
        wrappers: [
          {
            id: "wrap-1",
            keyVersion: 1,
            kind: "password",
            userId: "user-1",
            envelope: existingEnvelope,
            revokedAt: null,
          },
        ],
      }),
    );

    const success = vi.fn();
    render(
      <ChangeVaultPasswordDialog
        vault={{
          id: "vault-1",
          name: "Personal",
          organizationId: "org-1",
          createdAt: "2026-01-01",
        }}
        userId="user-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={success}
      />,
    );

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Current password"), "wrong-current-password");
    await user.type(screen.getByLabelText("New vault password"), "cedar-river-49-lamp");
    await user.type(screen.getByLabelText("Confirm new password"), "cedar-river-49-lamp");
    await user.click(screen.getByRole("button", { name: "Update password" }));

    await screen.findByText("Current password is incorrect.");
    expect(cryptoMock.wrapRemoteVaultKeyWithPassword).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
  });
});
