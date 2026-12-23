import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Status } from "./common";

describe("Status", () => {
  it("keeps polite status and assertive alert live regions mounted and collapsed when empty", () => {
    const { container } = render(<Status message="" />);
    const polite = container.querySelector('[role="status"]');
    const assertive = container.querySelector('[role="alert"]');

    expect(polite).toBeTruthy();
    expect(assertive).toBeTruthy();
    expect(polite?.getAttribute("aria-live")).toBe("polite");
    expect(polite?.getAttribute("aria-atomic")).toBe("true");
    expect(assertive?.getAttribute("aria-live")).toBe("assertive");
    expect(assertive?.getAttribute("aria-atomic")).toBe("true");
    expect(polite?.textContent).toBe("");
    expect(assertive?.textContent).toBe("");

    for (const region of [polite, assertive]) {
      expect(region?.className).toContain("h-0");
      expect(region?.className).toContain("m-0");
      expect(region?.className).toContain("overflow-hidden");
    }
    expect(container.querySelector('[data-slot="banner"]')).toBeNull();
  });

  it("injects error messages into the pre-mounted alert region without nested live regions", () => {
    const { container, rerender } = render(<Status message="" id="form-status" />);
    const polite = container.querySelector('[role="status"]');
    const assertive = container.querySelector('[role="alert"]');

    rerender(<Status message="Invalid credentials" tone="error" id="form-status" />);

    expect(container.querySelector('[role="status"]')).toBe(polite);
    expect(container.querySelector('[role="alert"]')).toBe(assertive);
    expect(assertive?.textContent).toContain("Invalid credentials");
    expect(polite?.textContent).toBe("");

    const banner = assertive?.querySelector<HTMLElement>("#form-status");
    expect(banner).toBeTruthy();
    expect(banner?.getAttribute("role")).toBe("none");
    expect(banner?.getAttribute("data-kind")).toBe("error");
    expect(assertive?.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull();
  });

  it.each([
    { tone: "success" as const, expectedKind: "success", message: "Saved changes" },
    { tone: undefined, expectedKind: "info", message: "Checking status" },
  ])(
    "injects $expectedKind messages into the pre-mounted polite status region",
    ({ tone, expectedKind, message }) => {
      const { container, rerender } = render(<Status message="" id="page-status" />);
      const polite = container.querySelector('[role="status"]');
      const assertive = container.querySelector('[role="alert"]');

      rerender(<Status message={message} tone={tone} id="page-status" />);

      expect(container.querySelector('[role="status"]')).toBe(polite);
      expect(container.querySelector('[role="alert"]')).toBe(assertive);
      expect(polite?.textContent).toContain(message);
      expect(assertive?.textContent).toBe("");

      const banner = polite?.querySelector<HTMLElement>("#page-status");
      expect(banner).toBeTruthy();
      expect(banner?.getAttribute("role")).toBe("none");
      expect(banner?.getAttribute("data-kind")).toBe(expectedKind);
      expect(polite?.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull();
    },
  );
});
