import { Setting } from "obsidian";
import { beforeEach, describe, expect, it } from "bun:test";

import { getCreatedElements, getTextComponents, resetObsidianMocks } from "../test-stubs/obsidian";
import { createFormErrorRegion, labelSettingControl, nextAccessibleId } from "./accessible-form";

beforeEach(resetObsidianMocks);

function createMockContainer(): HTMLElement {
  const host = new Setting(null as unknown as HTMLElement);
  return host.controlEl as unknown as HTMLElement;
}

describe("accessible-form helpers", () => {
  it("generates unique monotonic IDs", () => {
    const first = nextAccessibleId("field");
    const second = nextAccessibleId("field");
    const third = nextAccessibleId("error");

    expect(first).not.toBe(second);
    expect(second).not.toBe(third);
    expect(first).toMatch(/^synch-a11y-field-\d+$/);
    expect(third).toMatch(/^synch-a11y-error-\d+$/);
  });

  it("links setting nameEl and descEl via aria-labelledby and aria-describedby", () => {
    const setting = new Setting(null as unknown as HTMLElement)
      .setName("Vault name")
      .setDesc("A display name for this vault.");
    setting.addText((text) => {
      labelSettingControl(setting, text.inputEl);
    });

    const inputEl = getTextComponents()[0]!.inputEl;
    expect(setting.nameEl.id).toBeTruthy();
    expect(setting.descEl.id).toBeTruthy();
    expect(setting.nameEl.id).not.toBe(setting.descEl.id);
    expect(inputEl.getAttribute("aria-labelledby")).toBe(setting.nameEl.id);
    expect(inputEl.getAttribute("aria-describedby")).toBe(setting.descEl.id);
    expect(inputEl.getAttribute("aria-label")).toBeNull();
  });

  it("omits aria-describedby when descEl has no text and reuses existing element IDs", () => {
    const setting = new Setting(null as unknown as HTMLElement).setName("Organization");
    setting.nameEl.id = "existing-name-id";
    setting.addText((text) => {
      labelSettingControl(setting, text.inputEl);
    });

    const inputEl = getTextComponents()[0]!.inputEl;
    expect(setting.nameEl.id).toBe("existing-name-id");
    expect(inputEl.getAttribute("aria-labelledby")).toBe("existing-name-id");
    expect(inputEl.getAttribute("aria-describedby")).toBeNull();
  });

  it("supports an explicit aria-label override without aria-labelledby while preserving aria-describedby", () => {
    const setting = new Setting(null as unknown as HTMLElement)
      .setName("member@example.com · Set up access")
      .setDesc("Enter the verification code.");
    setting.addText((text) => {
      text.inputEl.setAttribute("aria-labelledby", "stale-id");
      labelSettingControl(setting, text.inputEl, { label: "Recipient verification code" });
    });

    const inputEl = getTextComponents()[0]!.inputEl;
    expect(inputEl.getAttribute("aria-label")).toBe("Recipient verification code");
    expect(inputEl.getAttribute("aria-labelledby")).toBeNull();
    expect(inputEl.getAttribute("aria-describedby")).toBe(setting.descEl.id);
  });

  it("creates a persistent alert region and updates aria-invalid and aria-describedby on linked controls", () => {
    const passwordSetting = new Setting(null as unknown as HTMLElement)
      .setName("Password")
      .setDesc("Choose a strong passphrase.");
    const confirmSetting = new Setting(null as unknown as HTMLElement).setName("Confirm password");

    let passwordEl!: HTMLInputElement;
    let confirmEl!: HTMLInputElement;
    passwordSetting.addText((text) => {
      passwordEl = text.inputEl;
      labelSettingControl(passwordSetting, text.inputEl);
    });
    confirmSetting.addText((text) => {
      confirmEl = text.inputEl;
      labelSettingControl(confirmSetting, text.inputEl);
    });

    const region = createFormErrorRegion(createMockContainer(), {
      controls: [passwordEl],
    });
    region.linkControl(confirmEl);

    const createdError = getCreatedElements().find((el) =>
      el.classes.includes("synch-modal-error"),
    );
    expect(createdError?.attributes.role).toBe("alert");
    expect(createdError?.attributes["aria-atomic"]).toBe("true");
    expect(createdError?.attributes.id).toBe(region.id);
    expect(createdError?.text).toBe("");

    region.setError("Passwords do not match.");
    expect(passwordEl.getAttribute("aria-invalid")).toBe("true");
    expect(confirmEl.getAttribute("aria-invalid")).toBe("true");
    expect(passwordEl.getAttribute("aria-describedby")).toBe(
      `${passwordSetting.descEl.id} ${region.id}`,
    );
    expect(confirmEl.getAttribute("aria-describedby")).toBe(region.id);

    region.setError("Password is too short.", [passwordEl]);
    expect(passwordEl.getAttribute("aria-invalid")).toBe("true");
    expect(passwordEl.getAttribute("aria-describedby")).toBe(
      `${passwordSetting.descEl.id} ${region.id}`,
    );
    expect(confirmEl.getAttribute("aria-invalid")).toBeNull();
    expect(confirmEl.getAttribute("aria-describedby")).toBeNull();

    region.setError(null);
    expect(passwordEl.getAttribute("aria-invalid")).toBeNull();
    expect(passwordEl.getAttribute("aria-describedby")).toBe(passwordSetting.descEl.id);
    expect(confirmEl.getAttribute("aria-invalid")).toBeNull();
    expect(confirmEl.getAttribute("aria-describedby")).toBeNull();
  });
});
