import type { Setting } from "obsidian";

let nextAccessibleIdCounter = 0;

export function nextAccessibleId(prefix: string): string {
  nextAccessibleIdCounter += 1;
  return `synch-a11y-${prefix}-${nextAccessibleIdCounter}`;
}

export interface AccessibleControlOptions {
  label?: string;
}

export interface FormErrorRegion {
  readonly el: HTMLParagraphElement;
  readonly id: string;
  linkControl(controlEl: HTMLElement): void;
  setError(message: string | null, invalidControls?: readonly HTMLElement[]): void;
}

export interface FormErrorRegionOptions {
  cls?: string;
  controls?: readonly HTMLElement[];
}

function hasText(element: HTMLElement): boolean {
  return (element.textContent ?? "").trim().length > 0;
}

function ensureElementId(element: HTMLElement, prefix: string): string {
  if (!element.id) {
    element.id = nextAccessibleId(prefix);
  }
  return element.id;
}

function getIdTokens(element: HTMLElement, attribute: string): string[] {
  const value = element.getAttribute(attribute);
  if (!value) {
    return [];
  }
  return value.split(/\s+/).filter(Boolean);
}

function setIdTokens(element: HTMLElement, attribute: string, tokens: readonly string[]): void {
  if (tokens.length === 0) {
    element.removeAttribute(attribute);
    return;
  }
  element.setAttribute(attribute, tokens.join(" "));
}

function addDescribedBy(controlEl: HTMLElement, id: string): void {
  const tokens = getIdTokens(controlEl, "aria-describedby");
  if (!tokens.includes(id)) {
    tokens.push(id);
    setIdTokens(controlEl, "aria-describedby", tokens);
  }
}

function removeDescribedBy(controlEl: HTMLElement, id: string): void {
  const tokens = getIdTokens(controlEl, "aria-describedby");
  const next = tokens.filter((token) => token !== id);
  if (next.length !== tokens.length) {
    setIdTokens(controlEl, "aria-describedby", next);
  }
}

export function labelSettingControl(
  setting: Setting,
  controlEl: HTMLElement,
  options?: AccessibleControlOptions,
): void {
  const explicitLabel = options?.label?.trim();
  if (explicitLabel) {
    controlEl.setAttribute("aria-label", explicitLabel);
    controlEl.removeAttribute("aria-labelledby");
  } else if (hasText(setting.nameEl)) {
    const nameId = ensureElementId(setting.nameEl, "setting-name");
    controlEl.setAttribute("aria-labelledby", nameId);
  }

  if (hasText(setting.descEl)) {
    const descId = ensureElementId(setting.descEl, "setting-desc");
    addDescribedBy(controlEl, descId);
  }
}

export function createFormErrorRegion(
  containerEl: HTMLElement,
  options?: FormErrorRegionOptions,
): FormErrorRegion {
  const el = containerEl.createEl("p", {
    cls: options?.cls ?? "synch-modal-error",
  });
  const id = ensureElementId(el, "error");
  el.setAttribute("role", "alert");
  el.setAttribute("aria-atomic", "true");

  const linkedControls = new Set<HTMLElement>(options?.controls ?? []);

  return {
    el,
    id,
    linkControl(controlEl: HTMLElement): void {
      linkedControls.add(controlEl);
    },
    setError(message: string | null, invalidControls?: readonly HTMLElement[]): void {
      const text = message?.trim() ? message : "";
      el.setText(text);

      if (!text) {
        for (const controlEl of linkedControls) {
          controlEl.removeAttribute("aria-invalid");
          removeDescribedBy(controlEl, id);
        }
        return;
      }

      const targets = invalidControls ?? [...linkedControls];
      const invalidSet = new Set<HTMLElement>(targets);
      for (const controlEl of invalidSet) {
        linkedControls.add(controlEl);
      }

      for (const controlEl of linkedControls) {
        if (invalidSet.has(controlEl)) {
          controlEl.setAttribute("aria-invalid", "true");
          addDescribedBy(controlEl, id);
        } else {
          controlEl.removeAttribute("aria-invalid");
          removeDescribedBy(controlEl, id);
        }
      }
    },
  };
}
