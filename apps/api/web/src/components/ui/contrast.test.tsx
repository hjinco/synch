import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Button } from "@/components/ui/button";

describe("WCAG AA control border and destructive contrast tokens", () => {
  it("renders Input with --control-border, 80% destructive invalid border, and 60% focus border", () => {
    render(<Input aria-label="Vault name" aria-invalid="true" />);
    const input = screen.getByRole("textbox", { name: "Vault name" });
    expect(input.className).toContain("border-control-border");
    expect(input.className).not.toContain("border-border");
    expect(input.className).toContain("aria-invalid:border-destructive/80");
    expect(input.className).toContain("focus:border-foreground/60");
    expect(input.className).toContain("aria-invalid:focus:border-foreground/60");
  });

  it("renders bordered SelectTrigger with --control-border at rest and 80% destructive border on error", () => {
    render(
      <>
        <Select defaultValue="a">
          <SelectTrigger aria-label="Role" />
          <SelectContent>
            <SelectItem index={0} value="a">
              Admin
            </SelectItem>
          </SelectContent>
        </Select>
        <Select defaultValue="a">
          <SelectTrigger aria-label="Invalid role" error="Required" />
          <SelectContent>
            <SelectItem index={0} value="a">
              Admin
            </SelectItem>
          </SelectContent>
        </Select>
      </>,
    );
    const trigger = screen.getByRole("combobox", { name: "Role" });
    expect(trigger.className).toContain("border-control-border");
    expect(trigger.className).not.toContain("border-border");

    const invalidTrigger = screen.getByRole("combobox", { name: "Invalid role" });
    expect(invalidTrigger.className).toContain("border-destructive/80");
  });

  it("renders tertiary Button with --control-border and forced-colors border across rest, active, and loading states", () => {
    render(
      <>
        <Button variant="tertiary">Cancel</Button>
        <Button variant="tertiary" active>
          Held
        </Button>
        <Button variant="tertiary" loading>
          Saving
        </Button>
      </>,
    );

    for (const name of ["Cancel", "Held", "Saving"]) {
      const button = screen.getByRole("button", { name });
      const bgLayer = button.querySelector<HTMLElement>("span[aria-hidden]");
      expect(bgLayer).not.toBeNull();
      expect(bgLayer!.className).toContain("var(--control-border)");
      expect(bgLayer!.className).not.toContain("var(--border)");
      expect(bgLayer!.className).toContain("forced-colors:border");
      expect(bgLayer!.className).toContain("forced-colors:border-[ButtonBorder]");
    }
  });

  it("renders destructive Button with dark red-300 text and forced-colors border across rest, active, and loading states", () => {
    render(
      <>
        <Button variant="destructive">Delete vault</Button>
        <Button variant="destructive" active>
          Confirming
        </Button>
        <Button variant="destructive" loading>
          Deleting
        </Button>
      </>,
    );

    for (const name of ["Delete vault", "Confirming", "Deleting"]) {
      const button = screen.getByRole("button", { name });
      expect(button.className).toContain("var(--color-red-300,oklch(80.8%_0.114_19.571))");
      expect(button.className).not.toContain("var(--color-red-400");
      const bgLayer = button.querySelector<HTMLElement>("span[aria-hidden]");
      expect(bgLayer).not.toBeNull();
      expect(bgLayer!.className).toContain("forced-colors:border");
      expect(bgLayer!.className).toContain("forced-colors:border-[ButtonBorder]");
    }
  });
});
