import { jsonBody, requestUrl } from "./fetch-test-helpers";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import type { Translator } from "../lib/i18n";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { VaultsPage } from "./vaults";
import { CreateVaultDialog, DeleteVaultDialog } from "../components/vault-dialogs";
import { translator } from "../lib/i18n";
import { session, organization, selfHostedOrganization, json, useFlowFetch } from "./flow-fixtures";

const fetchMock = useFlowFetch();

const cryptoMock = vi.hoisted(() => ({
  validateVaultPassword: vi.fn(),
  createPasswordWrappedRemoteVaultKey: vi.fn(),
}));
await vi.mock("../../vendor/vault-crypto.js", () => cryptoMock);
beforeEach(() => {
  cryptoMock.validateVaultPassword.mockReset().mockReturnValue({ ok: true });
  cryptoMock.createPasswordWrappedRemoteVaultKey.mockReset();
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
    const toggles = screen.getAllByRole("button", { name: "Show password" });
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) expect(toggle.hasAttribute("disabled")).toBe(true);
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

  it("reveals passwords independently without submitting the form", async () => {
    render(
      <CreateVaultDialog
        organizationId="org-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={() => {}}
      />,
    );
    const user = userEvent.setup();
    const password = screen.getByLabelText("Vault password") as HTMLInputElement;
    const confirm = screen.getByLabelText("Confirm vault password") as HTMLInputElement;
    const [toggle, confirmToggle] = screen.getAllByRole("button", { name: "Show password" });
    await user.type(screen.getByLabelText("Vault name"), "Personal");
    await user.type(password, "correct-passphrase");
    await user.type(confirm, "correct-passphrase");

    await user.click(toggle);
    expect(password.type).toBe("text");
    expect(confirm.type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Hide password");
    await user.click(confirmToggle);
    await user.click(toggle);
    expect(password.type).toBe("password");
    expect(confirm.type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(cryptoMock.createPasswordWrappedRemoteVaultKey).not.toHaveBeenCalled();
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
    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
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
    const firstItem = await screen.findByRole("menuitem", { name: "Copy vault ID" });
    await waitFor(() => expect(document.activeElement).toBe(firstItem));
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
  it("links CreateVaultDialog field errors to their inputs and clears invalid state on edit", async () => {
    render(
      <CreateVaultDialog
        locale="ko"
        organizationId="org-1"
        t={await translator("vaults", "en")}
        onClose={() => {}}
        onSuccess={() => {}}
      />,
    );
    const user = userEvent.setup();
    const form = screen.getByRole("dialog").querySelector("form")!;
    const nameInput = screen.getByLabelText("Vault name");
    const passwordInput = screen.getByLabelText("Vault password");
    const confirmInput = screen.getByLabelText("Confirm vault password");

    // Name validation error
    fireEvent.submit(form);
    const nameError = await screen.findByRole("alert");
    expect(nameError.id).toBe("create-error");
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe("create-error");
    expect(passwordInput.getAttribute("aria-invalid")).toBeNull();
    expect(confirmInput.getAttribute("aria-invalid")).toBeNull();

    await user.type(nameInput, "Vault");
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    // Password validation error preserves create-password-hint
    cryptoMock.validateVaultPassword.mockReturnValueOnce({
      ok: false,
      code: "min_length",
      count: 12,
    });
    await user.type(passwordInput, "short");
    await user.type(confirmInput, "short");
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    const passwordError = await screen.findByRole("alert");
    expect(passwordError.id).toBe("create-error");
    expect(passwordInput.getAttribute("aria-invalid")).toBe("true");
    expect(passwordInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBe("true");
    expect(passwordInput.getAttribute("aria-describedby")?.split(" ")).toEqual([
      "create-password-hint",
      "create-error",
    ]);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(confirmInput.getAttribute("aria-invalid")).toBeNull();

    await user.type(passwordInput, "-passphrase");
    expect(passwordInput.getAttribute("aria-invalid")).toBeNull();
    expect(passwordInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBeNull();
    expect(passwordInput.getAttribute("aria-describedby")).toBe("create-password-hint");

    // Confirmation mismatch error
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    const confirmError = await screen.findByRole("alert");
    expect(confirmError.id).toBe("create-error");
    expect(confirmError.textContent).toContain("Passwords do not match.");
    expect(confirmInput.getAttribute("aria-invalid")).toBe("true");
    expect(confirmInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBe("true");
    expect(confirmInput.getAttribute("aria-describedby")).toBe("create-error");
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(passwordInput.getAttribute("aria-invalid")).toBeNull();

    await user.type(confirmInput, "-passphrase");
    expect(confirmInput.getAttribute("aria-invalid")).toBeNull();
    expect(confirmInput.closest("[data-slot=field]")?.getAttribute("data-invalid")).toBeNull();
    expect(confirmInput.getAttribute("aria-describedby")).toBeNull();

    // Form-level API error does not mark any individual input invalid
    cryptoMock.createPasswordWrappedRemoteVaultKey.mockResolvedValueOnce({
      envelope: { version: 1 },
      remoteVaultKey: new Uint8Array([1, 2, 3]),
    });
    fetchMock.mockResolvedValueOnce(json({ code: "vault_limit_exceeded", message: "Vault limit reached" }, 403));
    await user.click(screen.getByRole("button", { name: "Create vault" }));
    const formError = await screen.findByRole("alert");
    expect(formError.id).toBe("create-error");
    expect(formError.textContent).toContain("현재 요금제의 원격 vault 한도");
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(passwordInput.getAttribute("aria-invalid")).toBeNull();
    expect(confirmInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();
    expect(passwordInput.getAttribute("aria-describedby")).toBe("create-password-hint");
    expect(confirmInput.getAttribute("aria-describedby")).toBeNull();
  });
  it("links DeleteVaultDialog error to the confirmation input and clears it on edit", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "Try again" }, 503));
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
        onSuccess={() => {}}
      />,
    );
    const user = userEvent.setup();
    const input = screen.getByLabelText("Type the vault name to confirm");
    const field = input.closest<HTMLElement>("[data-slot=field]")!;
    await user.type(input, "My Vault");
    await user.click(screen.getByRole("button", { name: "Delete permanently" }));

    const alert = await within(field).findByRole("alert");
    expect(alert.textContent).toContain("Try again");
    expect(alert.id).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("data-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);

    await user.type(input, "!");
    expect(within(field).queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(field.getAttribute("data-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();
  });

  it("allows first-run users with zero vaults to create their first vault from /vaults", async () => {
    let created = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [organization] });
      if (url === "/v1/vaults" && init?.method === "POST") {
        created = true;
        return json({ id: "v-first" });
      }
      return json({
        vaults: created
          ? [{ id: "v-first", name: "First vault", organizationId: organization.id, createdAt: "2026-01-01" }]
          : [],
      });
    });
    cryptoMock.createPasswordWrappedRemoteVaultKey.mockResolvedValue({
      envelope: { version: 1 },
      remoteVaultKey: new Uint8Array([4, 5, 6]),
    });

    render(
      <VaultsPage
        organizationId={organization.id}
        openOrganization={vi.fn()}
        t={await translator("vaults", "en")}
        locale="en"
      />,
    );

    await screen.findByRole("heading", { name: "Start syncing your Obsidian vault" });
    const createButton = screen.getByRole("button", { name: "Create vault" });
    await userEvent.click(createButton);

    const dialog = within(await screen.findByRole("dialog", { name: "Create remote vault" }));
    await userEvent.type(dialog.getByLabelText("Vault name"), "First vault");
    await userEvent.type(dialog.getByLabelText("Vault password"), "secret-vault-passphrase");
    await userEvent.type(dialog.getByLabelText("Confirm vault password"), "secret-vault-passphrase");
    await userEvent.click(dialog.getByRole("button", { name: "Create vault" }));

    await waitFor(() => {
      const creation = fetchMock.mock.calls.find(([url, init]) => url === "/v1/vaults" && init?.method === "POST");
      expect(creation).toBeTruthy();
      expect(jsonBody(creation![1]?.body)).toEqual({
        name: "First vault",
        organizationId: organization.id,
        initialWrapper: { kind: "password", envelope: { version: 1 } },
      });
    });

    await screen.findByRole("dialog", { name: "Connect “First vault” in Obsidian" });
    expect(screen.getByText(/select “First vault”/)).toBeTruthy();
    await screen.findByText("First vault");
  });

  it("keeps the storage cap per vault when a Plus organization has two vaults", async () => {
    const plan = { id: "plus", name: "Plus", limits: { syncedVaults: 3, storageLimitBytes: 5_000_000_000 } };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [{ ...organization, plan }] });
      return json({ vaults: ["A", "B"].map(name => ({
        id: name, name, organizationId: organization.id, createdAt: "2026-01-01",
        storageUsedBytes: 3_000_000_000,
      })) });
    });
    render(<VaultsPage organizationId={organization.id} openOrganization={vi.fn()}
      t={await translator("vaults", "en")} locale="en" />);
    const quota = await screen.findByRole("region", { name: "Plan quota summary" });
    expect(within(quota).getByText("6 GB used")).toBeTruthy();
    expect(within(quota).queryByRole("progressbar")).toBeNull();
    expect(screen.getAllByText(/3 GB \/ 5 GB/)).toHaveLength(2);
  });

  it("shows quota summary bar, per-vault storage, Upgrade links, and blocks vault creation at limit", async () => {
    const freeOrg = {
      ...organization,
      billingUrl: "https://synch.run/billing?organizationId=org-1",
      plan: {
        id: "free",
        name: "Sync Free",
        limits: { syncedVaults: 1, storageLimitBytes: 1_000_000_000 },
      },
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [freeOrg] });
      return json({
        vaults: [
          {
            id: "v1",
            name: "Personal Notes",
            organizationId: "org-1",
            createdAt: "2026-12-12T00:00:00.000Z",
            storageUsedBytes: 142_000_000,
            storageLimitBytes: 1_000_000_000,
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

    await screen.findByText("Personal Notes");
    const quota = screen.getByRole("region", { name: "Plan quota summary" });
    expect(within(quota).getByText("Free")).toBeTruthy();
    expect(within(quota).getByText("1 of 1 vault used")).toBeTruthy();
    expect(within(quota).getByText("142 MB of 1 GB")).toBeTruthy();
    expect(within(quota).getByRole("link", { name: "Billing" }).getAttribute("href")).toBe(
      "https://synch.run/billing?organizationId=org-1",
    );
    expect(within(quota).getByRole("link", { name: "Upgrade to Plus" }).getAttribute("href")).toBe(
      "https://synch.run/billing?organizationId=org-1",
    );
    expect(screen.getByText(/142 MB \/ 1 GB/)).toBeTruthy();

    const createButton = screen.getByRole("button", { name: "Create vault" }) as HTMLButtonElement;
    expect(createButton.disabled).toBe(true);
    await userEvent.click(createButton);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cryptoMock.createPasswordWrappedRemoteVaultKey).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    expect(await screen.findByRole("menuitem", { name: "Upgrade" })).toBeTruthy();
  });

  it.each([null, selfHostedOrganization.billingUrl])("only shows actual storage on community servers (billing URL %s)", async billingUrl => {
    const org = { ...selfHostedOrganization, billingUrl };
    fetchMock.mockImplementation(async input => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [org] });
      return json({ vaults: [20, 30].map(size => ({
        id: String(size), name: `Notes ${size}`, organizationId: org.id, createdAt: "2026-01-01",
        storageUsedBytes: size * 1_000_000, storageLimitBytes: 1_000_000_000,
      })) });
    });
    render(<VaultsPage organizationId={org.id} openOrganization={vi.fn()}
      t={await translator("vaults", "en")} locale="en" />);
    await screen.findByText("50 MB used");
    expect(screen.getByText(/· 20 MB$/)).toBeTruthy();
    expect(screen.getByText(/· 30 MB$/)).toBeTruthy();
    expect(screen.queryByText(/Self Hosted|1 GB|2 vaults/i)).toBeNull();
    expect(screen.queryByRole("region", { name: "Plan quota summary" })).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("link", { name: /billing|upgrade/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    await screen.findByRole("menuitem", { name: "Delete account" });
    expect(screen.queryByRole("menuitem", { name: /billing|upgrade/i })).toBeNull();
  });

  it("excludes deleting vaults from the Starter count when billing is unavailable", async () => {
    const starterOrg = {
      ...organization,
      billingUrl: null,
      plan: {
        id: "starter",
        name: "Sync Starter",
        limits: { syncedVaults: 1, storageLimitBytes: 1_000_000_000 },
      },
    };
    fetchMock.mockImplementation(async (input) => {
      const url = requestUrl(input);
      if (url.includes("get-session")) return json(session);
      if (url === "/v1/organizations") return json({ organizations: [starterOrg] });
      return json({
        vaults: [
          {
            id: "v-deleting",
            name: "Deleting Notes",
            organizationId: "org-1",
            createdAt: "2026-12-12T00:00:00.000Z",
            deletionStatus: "running",
            storageUsedBytes: 50_000_000,
            storageLimitBytes: 1_000_000_000,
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

    await screen.findByText("Deleting Notes");
    const quota = screen.getByRole("region", { name: "Plan quota summary" });
    expect(within(quota).getByText("0 of 1 vault used")).toBeTruthy();
    expect(within(quota).queryByRole("link", { name: "Billing" })).toBeNull();
    expect(within(quota).queryByRole("link", { name: "Upgrade to Plus" })).toBeNull();

    const createButton = screen.getByRole("button", { name: "Create vault" }) as HTMLButtonElement;
    expect(createButton.disabled).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Account menu for Owner" }));
    expect(screen.queryByRole("menuitem", { name: "Upgrade" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Manage billing" })).toBeNull();
  });
});
